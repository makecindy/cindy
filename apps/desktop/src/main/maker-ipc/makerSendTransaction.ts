import { QUEUED_TURN_BATCH, QUEUED_TURN_BATCH_ATTEMPT, type QueuedTurnBatchAttempt } from './queuedTurnBatch.js';
import { CodexAccountReadDeferred } from '../subscription-accounts/accountServiceError.js';
import { messageContainsImage } from '../model-groups/applyTurnRouting.js';
import { acceptedAttachmentReplay, type ACCEPTED_ATTACHMENT_REPLAY } from './attachmentReplay.js';
import { isIndependentSchedulerOrigin, TRUSTED_DESKTOP_QUEUE_ORIGIN, type TrustedDesktopQueueOriginReceipt } from './queuedInputOrigin.js';
export { TRUSTED_DESKTOP_QUEUE_ORIGIN, TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT, stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin, restoreTrustedDesktopQueuedOrigin, revokeTrustedDesktopQueuedOrigin } from './queuedInputOrigin.js';
import { FORWARDED_REQUEST_RECEIPT } from '../../shared/forwardedRequest.js';
import { teammateRoutineReviewIntent } from '../../shared/botAutonomy.js';
import { SnapshotOperationDeadlineError } from '../utils/operationBudget.js';
import type { AutoReviewUserIntent } from '@cindy/maker-core';
import {
  AgentStartupStoppedError,
  TurnDispatchUnconfirmedError,
  PI_CACHE_RECOVERY_EXPECTATION,
  MODEL_REQUEST_CONTROL,
  CodexResumePreparationBlockedError,
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  INHERITED_CAPABILITY_SELECTION,
  MAIN_OWNED_SEND_CONTEXT,
  ASYNC_QUESTION_ANSWER,
  PINNED_SKILL_INVOCATION,
  LIBRARY_READ_ROOT,
  defusePluginEngineWireEnvelope,
  type AgentKind,
  type EngineKind,
  type MainOwnedSendContext,
  type SessionSendOptions,
  type Session,
  type SessionSendResult,
  type UserMessage,
} from '@cindy/maker-core';
import {
  CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
  buildLateSessionReferenceReadNote,
  type AgentSendToSessionHint,
  type AgentSessionReadHint,
} from '@cindy/maker-shared/agent-input-projection';
import {
  FEISHU_CARD_REPLY,
  appendNoteToMakerUserMessage,
  type AgentInputMakerMessage,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { readStartupReplayScope } from '../../shared/sharedTaskRecovery.js';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../shared/workingDir.js';
import { workdirDiagnosticContext, workdirDiagnosticErrorCode, workdirDiagnosticId, type WorkdirDiagnosticLogger } from '../workdirDiagnostics.js';

import {
  createHostSendFailure,
  type DesktopMakerSendResult,
  toCompatibleMakerSendResult,
  toDesktopSessionDispatchOutcome,
} from '../maker-host/send-outcome.js';
import { isCredentialModeSwitchBusyError } from '../maker-host/codex-credential-switch.js';
import { ProviderGroupUsageLimitError } from '../provider-group/failurePolicy.js';
import type { SharedReconnectSendEvidence } from '../remote-agent/controller/proxyHandle.js';
import { routinePermissionSnapshot } from '../maker-host/routinePermission.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  extractPlainText,
  prependHandoffToUserMessage,
  prependNoteToWireUserMessage,
  type HandoffWireMessage,
} from './agentHandoff.js';
import type { MessageSourceDevice, MessageSourceHostDevice } from '@cindy/maker-shared/message-source';
import { RuntimePluginControlError } from '../cindy-brain/runtimeControl.js';
import { appendRuntimePluginContext, runtimePluginInputText } from './runtimePlugins.js';
import {
  buildClientEnvironmentNote,
  shouldPrependMobileClientPromptNote,
} from './mobileClientPromptNote.js';
import { buildWireMessageSourceNote, readWireSourceDevice, readWireSourcePlugin } from './messageSourceNote.js';
import { buildCindyMakeTaskNote } from '../cindy-make/taskNote.js';
import { SIDE_CHAT_CONTEXT } from './sideChatContext.js';
import type { ClassicalReplyStyleId } from '@cindy/maker-shared/classical-reply';
import type { SupportedLocale } from '../../shared/locale.js';
import {
  buildUiLanguageErrorNote,
  turnClassicalStyleFromSendOpts,
  turnUiLanguageFromSendOpts,
} from './uiLanguageErrorNote.js';
import { prependPrivateChatContext, type PrivateChatContext } from './privateChatContext.js';
import type { RepeatableWireNotes, WireNotePlan } from './wireNoteMemory.js';
import {
  excludeDirectoryGrantConflicts,
  directoryGrantsForRuntime,
  extraDirsForRuntime,
  libraryExtraDirSlot,
  isLibraryExtraDirSlot,
  validateExtraDirs,
} from './extraDirsValidator.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import { getImMaker } from '../im/shared/runtimePorts.js';
import { createFeishuGroupTurnPermissionPolicy } from '../im/feishu/permissionPolicy.js';
import { createSharedTaskGuestMemoryTurnPolicy } from '../im/shared/channelToolPolicy.js';
import { withBlockedSharedGuestMemory } from '../maker-host/sharedGuestMemoryGuard.js';
import { noteSharedChannelSession, sharedSessionCarriesAccountIndex } from '../im/shared/channelSessionLanes.js';
import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { TELEGRAM_QUESTION_ORIGIN, activateTelegramQuestionReply, withTelegramQuestionPolicy, withImTurnPermissions } from './telegramQuestionReply.js';
import { HOST_WAKE_ROUTE, channelTurnReservation, channelTurnSourceFor, type HostWakeRoute } from './channelTurnSignal.js';
import type { CindyLearnInvocationGrant } from '../learn-host/invocationGrant.js';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, restoreAutoReviewUserIntent, type AutoReviewHistory } from './autoReviewUserIntent.js';
import type { McpAppModelContext } from '../mcp-apps/host.js';
import { MCP_APP_MESSAGE_GUARD, type McpAppMessageGuard } from '../mcp-apps/message.js';
import { runTaskActionRequest } from './taskActionAuthorization.js';

type CreateOpts = MakerSessionCreateOpts;

export interface BootstrapDirectoryGrantDeps {
  /** Host-only: a temporary workspace must not turn unavailable grants into revocations. */
  preservePersistedGrants?: boolean;
  statDirectory?: (dir: string) => Promise<{ isDirectory(): boolean }>;
  realpathDirectory?: (dir: string) => Promise<string>;
  readPersistedWritableDirs(sessionId: string): Promise<string[]>;
  persistExistingSession(
    sessionId: string,
    patch: { extraDirs: string[]; writableDirs: string[] },
  ): Promise<void>;
}

function sameDirectoryList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Apply the exact directory-grant subset that a session may start with. Existing local
 * session rows are narrowed before the runtime is created, so a failed persist cannot
 * leave a stale grant waiting to be reactivated on the next lazy bootstrap.
 */
export async function prepareDirectoryGrantsForBootstrap(
  opts: CreateOpts,
  deps: BootstrapDirectoryGrantDeps,
): Promise<void> {
  const libraryRoot = opts.remoteHostId ? undefined : opts[LIBRARY_READ_ROOT];
  const runtimeDirs = opts.extraDirs ?? [];
  if (runtimeDirs.some((dir) => isLibraryExtraDirSlot(dir.trim()))) {
    throwIpcError('INVALID_PARAMS', 'extraDirs must not contain Host-owned library slots');
  }
  // Restore one Host-owned occurrence, retaining any independent user grant.
  const libraryIndex = libraryRoot ? runtimeDirs.lastIndexOf(libraryRoot) : -1;
  const requestedExtraDirs = runtimeDirs.map((dir, index) =>
    index === libraryIndex ? libraryExtraDirSlot(dir) : dir);
  // Writable roots are a Main-owned persisted grant. CREATE_SESSION and lazy SEND payloads are
  // renderer/device-link controlled, so bootstrap must replace them with SQLite truth.
  const requestedWritableDirs =
    typeof opts.id === 'string' && opts.id
      ? await deps.readPersistedWritableDirs(opts.id)
      : [];
  const extraValidation = await validateExtraDirs(requestedExtraDirs, opts.workingDir, deps.statDirectory);
  const writableValidation = await validateExtraDirs(requestedWritableDirs, opts.workingDir, deps.statDirectory);
  const extraDirs = extraValidation.valid;
  const writableDirs = await excludeDirectoryGrantConflicts(writableValidation.valid, extraDirsForRuntime(extraDirs), deps.realpathDirectory);

  if (opts.extraDirs !== undefined || extraDirs.length > 0) Object.assign(opts, directoryGrantsForRuntime(extraDirs));
  if (opts.writableDirs !== undefined || writableDirs.length > 0) opts.writableDirs = writableDirs;

  const changed =
    !sameDirectoryList(requestedExtraDirs, extraDirs) ||
    !sameDirectoryList(requestedWritableDirs, writableDirs);
  if (!changed || deps.preservePersistedGrants || opts.remoteHostId || typeof opts.id !== 'string' || !opts.id) return;

  await deps.persistExistingSession(opts.id, { extraDirs, writableDirs });
}

type IpcUserMessage =
  string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> };


type MakerSendOptions = {
  feishuGuestScope?: AgentInputQueuedMessage['feishuGuestScope'];
  [FEISHU_CARD_REPLY]?: AgentInputQueuedMessage['feishuCardReply'];
  directSessionRecovery?: AgentInputQueuedMessage['directSessionRecovery'];
  readonly [TELEGRAM_QUESTION_ORIGIN]?: import('@cindy/maker-core').SendOrigin;
  readonly [HOST_WAKE_ROUTE]?: HostWakeRoute;
  /** Main-only observation: preparation may have side effects even if selection later changes. */
  onRuntimePreparation?: () => void;
  reconnectRecovery?: {
    canCapture?(session: object): boolean;
    onUndispatchedFailure?(): void;
    signal: AbortSignal;
    schedulerRunSignal?: AbortSignal;
    isCurrent(): boolean;
    wasStopped?(): boolean;
  };
  onUndispatchedRetry?: () => void;
  readonly [MODEL_REQUEST_CONTROL]?: import('@cindy/maker-core').ModelRequestControl;
  readonly [PI_CACHE_RECOVERY_EXPECTATION]?: import('@cindy/maker-core').SendOptions[typeof PI_CACHE_RECOVERY_EXPECTATION];
  /** Main-only live card guard, never serialized to queue history or provider options. */
  readonly [MCP_APP_MESSAGE_GUARD]?: McpAppMessageGuard;
  readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
  retryUserClientId?: string;
  toolsDisabled?: boolean;
  readonly [AUTO_REVIEW_SOURCE_CONTENT]?: UserMessage['content'];
  /** Main-only continuation: a restored intent is not an authored user turn. */
  readonly [AUTO_REVIEW_USER_INTENT]?: AutoReviewUserIntent;
  readonly [INHERITED_CAPABILITY_SELECTION]?: string;
  readonly [MAIN_OWNED_SEND_CONTEXT]?: MainOwnedSendContext;
  readonly [ASYNC_QUESTION_ANSWER]?: true;
  messageUuid?: string;
  userName?: string;
  throwOnStartFailure?: boolean;
  /** Host-owned per-turn lifecycle correlation; maker-core stamps it on AgentEvent. */
  turnAttemptToken?: number;
  /**
   * Legacy Continue hint retained for older controllers. Every accepted send now
   * acknowledges the old interrupted marker on the executor, including ordinary
   * input; controllers must never supply the acknowledgement timestamp.
   */
  ackInterruptedTurnOnDispatch?: boolean;
  signal?: AbortSignal;
  /** Coordinator leftover reclaim: capture vendor generation at Session reservation. */
  onVendorTurnReserved?: (generation: number) => void;
  /**
   * scheduler 排队消息的来源标记(coordinator drain 透传,见 AgentInputSendOpts.origin)。
   * 打到 sess.send 的 origin(本轮 turnOrigin)并合进落库 user 消息 agentMeta.origin。
   */
  origin?: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId?: string };
  /**
   * 手机来源(coordinator 从队列项透传;**main 构造,不是 wire 输入**——直连 maker:send
   * 的客户端 sendOpts 在 sessionSendHandler 边界被剥掉,见那里的说明)。
   *
   * 必须认这一条:手机会话页所有发送都走 input:enqueue / input:steer,drain 派发时
   * 入队时的 async context 早已结束,只靠 isMobileClientInvoke() 实际读不到来源。
   */
  fromMobileClient?: boolean;
  /** Coordinator-stamped interface language. Direct wire values are stripped. */
  uiLanguage?: string;
  /** Classical output style stamped with uiLanguage. Direct wire values are stripped. */
  classicalStyle?: string;
  /** Coordinator-transmitted provenance for device-link input.enqueue. */
  fromDeviceLinkClient?: boolean;
  /**
   * 远程设备来源(coordinator 从队列项透传,或直连 maker:send 的 IPC 边界按 invoke
   * context 盖章;wire 值在 stripMainOnlySendOpts 剥掉)。驱动 `[客户端说明]` 与
   * 落库 agentMeta.sourceDevice;只用于归属,不是权限判据。
   */
  sourceDevice?: MessageSourceDevice;
  [QUEUED_TURN_BATCH]?: NonNullable<MakerSendOptions['persistUserMessage']>[];
  [QUEUED_TURN_BATCH_ATTEMPT]?: QueuedTurnBatchAttempt;
  persistUserMessage?: {
    [AUTO_REVIEW_SOURCE_CONTENT]?: string;
    [FORWARDED_REQUEST_RECEIPT]?: AgentInputQueuedMessage['autoReviewUserText'];
    botTaskCoordination?: AgentInputQueuedMessage['botTaskCoordination'];
    sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
    /** Host-owned preset-silent marker (excluded from owner intervention SQL & adds wire note). */
    silentInput?: unknown;
    /** 插件来源(只写入 agentMeta.sourcePlugin 并生成 `[消息来源]`,不传给 maker-core)。 */
    sourcePlugin?: unknown;
    clientId?: unknown;
    content?: unknown;
    agentFacingWireContent?: unknown;
    sdkSessionId?: unknown;
    delivery?: unknown;
    shouldBroadcast?: unknown;
    onPersisting?: unknown;
    onPersisted?: unknown;
    onPersistFailed?: unknown;
    /** Main-owned clear token captured before the accepted persistence await. */
    expectedClearBoundaryMs?: unknown;
    /** Main-owned input generation captured before async preparation. */
    expectedInputGeneration?: unknown;
    /**
     * 自动续跑标记(coordinator drain 透传,见 AgentInputQueuedMessage.autoResume)。
     * 合进落库 user 消息的 agentMeta.autoResume:renderer 据此隐藏气泡并渲染
     * 「已自动继续」,host 的 createDbMessage 据此跳过自动续跑额度充值。
     */
    autoResume?: unknown;
    /** Main-only source of the exact user input this automatic retry sends again. */
    automaticReplaySourceClientId?: string;
    /** 本次自动续跑的展示信息(合进 agentMeta.autoResumeInfo,供活动行 param 位与展开详情)。 */
    autoResumeInfo?: unknown;
    /** Manual and automatic retries share the same durable recovery handoff. */
    recoveryCheckpoint?: unknown;
    /** 队列自动来源(只写入 agentMeta,不传给 maker-core 的 turn origin)。 */
    origin?: unknown;
  };
  /** Main-owned clear token used by the final vendor fence. */
  expectedClearBoundaryMs?: unknown;
  /** Main-owned input generation used by the final vendor fence. */
  expectedInputGeneration?: unknown;
};

function readTrustedDesktopQueueReceipt(
  persistUserMessage: MakerSendOptions['persistUserMessage'] | null,
): TrustedDesktopQueueOriginReceipt | undefined {
  if (!persistUserMessage || typeof persistUserMessage.origin !== 'object'
    || persistUserMessage.origin === null
    || (persistUserMessage.origin as { kind?: unknown }).kind !== 'desktop') return undefined;
  const value = (persistUserMessage.origin as Record<PropertyKey, unknown>)[TRUSTED_DESKTOP_QUEUE_ORIGIN];
  if (typeof value !== 'object' || value === null) return undefined;
  const receipt = value as Partial<TrustedDesktopQueueOriginReceipt>;
  return typeof receipt.clientId === 'string'
    && typeof receipt.persistedContent === 'string'
    && typeof receipt.text === 'string'
    ? receipt as TrustedDesktopQueueOriginReceipt
    : undefined;
}

function extractIpcUserMessageText(message: IpcUserMessage): string {
  return typeof message === 'string' ? extractPlainText(message) : extractPlainText(message.content);
}

function isClosingOrClosedSession(sess: MakerSendTransactionSession | null | undefined): boolean {
  if (!sess) return false;
  return sess.hasStartedClosing?.() === true || sess.getStatus?.() === 'closed';
}

function isSessionUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'SESSION_CLOSING' || code === 'SESSION_CLOSED' || code === 'SESSION_ERROR';
}

export interface MakerSendTransactionSession {
  readonly agentDeviceId?: string | null;
  readonly capabilities?: Session['capabilities'];
  readonly stablePermissionModeState?: Session['stablePermissionModeState'];
  readonly stablePlanModeState?: Session['stablePlanModeState'];
  readonly sendToSessionHint?: AgentSendToSessionHint;
  readonly sessionReadHint?: AgentSessionReadHint;
  hostStartupPreferences?: CreateOpts['hostStartupPreferences'];
  id: string;
  /** Exact in-memory incarnation; a reused session id must not inherit turn grants. */
  instanceId: string;
  agentKind: EngineKind;
  readonly model?: string;
  workDir: string;
  remoteHostId: string | null;
  /** Error sessions stay registered while their underlying handle cleanup is retried. */
  retryFailedRuntimeCapabilityCapture?(): void;
  getStatus?(): 'active' | 'aborting' | 'closed' | 'error';
  hasStartedClosing?(): boolean;
  /** Codex host-owned evidence: a provider turn crossed acceptance on this runtime. */
  codexThreadMayHaveRollout?: boolean;
  isTurnRunning(): boolean;
  getPluginEngineCommandNames?(): readonly string[];
  /** 项目资源漂移且满足回收空闲口径(仅 pi 本地根任务实现;其余会话缺省,永不回收)。 */
  hasRecyclableProjectResourceDrift?(): boolean;
  send(message: UserMessage | string, opts?: SessionSendOptions): Promise<SessionSendResult>;
}

export interface MakerSendTransactionLog {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface MakerSendTransactionDeps {
  /** Synchronous executor facts; returns a snapshot only on fallback mismatch. */
  readDispatchRoute?(session: MakerSendTransactionSession, scheduled: boolean): import('@cindy/maker-shared/message-source').MessageDispatchRoute | undefined;
  onUserProviderDispatch?(sessionId: string): void;
  onManualPiDispatch?(sessionId: string): void;
  /** Read launcher preferences at dispatch time, not at module initialization. */
  /** Null when the launcher has no interface-language preference. */
  getResolvedMainLocale(): SupportedLocale | null;
  getMainClassicalStyle(): ClassicalReplyStyleId;
  /** Use the launcher's existing App registry; never create a parallel registry. */
  readMcpAppModelContext(sessionId: string): Promise<McpAppModelContext>;
  prepareRuntimePrompt?(sessionId: string): Promise<void> | undefined;
  composeRuntimeContext?(sessionId: string, readText: () => string, signal?: AbortSignal): Promise<string> | undefined;
  prepareRuntimeTurn?(sessionId: string, message: unknown, signal?: AbortSignal,
    onPreparation?: () => void): Promise<{
    options?: Partial<SessionSendOptions>; failure?: DesktopMakerSendResult;
  }> | undefined;
  getSession(sessionId: string): MakerSendTransactionSession | undefined | null;
  closeSession(sessionId: string): Promise<void>;
  /** 资源漂移回收必须走 Maker 的 runtime-refresh 原因(直接 Session.close 会被
   * IM runner 当 unexpected 丢弃排队回合);内部用 closeSessionIfCurrent 幂等。 */
  closeSessionIfCurrent(sessionId: string): Promise<void>;
  preflightBotRuntimeResources(opts: CreateOpts): Promise<void>;
  getSessionMeta(sessionId: string): Promise<{ title?: string } | null>;
  /** The same clear/rewind-filtered transcript used for native context handoffs. */
  readAutoReviewHistory?(sessionId: string): Promise<AutoReviewHistory>;
  readScheduledPermissions?(sessionId: string): Promise<{ permissionMode: unknown; planModeEnabled: unknown } | null>;
  /** Scheduler-only final route check, after asynchronous send preparation. */
  assertScheduledDispatchRoute?(sessionId: string): Promise<void>;
  ensureRemoteReadyForSessionStart(params: {
    session?: { agentKind: EngineKind; remoteHostId: string | null } | null;
    createOpts?: unknown;
  }): Promise<void>;
  checkWorkDirExists(
    sessionId: string,
    workingDir: string | undefined | null,
    agentKind: EngineKind | undefined,
    remoteHostId?: string | null,
    opts?: { suppressMissingBroadcast?: boolean },
  ): Promise<boolean>;
  resolveRecoveredWorkingDir?(sessionId: string, workingDir: string): string;
  isPersistedWorktreeFallback?(workingDir: string): boolean;
  /**
   * 纯文件系统探测(不做 recovery / mkdir / 广播)。判断 DB 里的 working_dir 是否
   * **真实存在** —— 会话移动后 runtime cwd 与 DB 漂移时,只有确认 DB 目录真实存在
   * 才重建 runtime,不能把不存在的目录"恢复"成空文件夹。
   */
  statDirectory(dir: string): Promise<{ isDirectory(): boolean }>;
  /**
   * 读 DB 里既有会话的权威 working_dir(行不存在 → null)。lazy-create 把它当唯一
   * 真源直接采纳；rehydrate 只在 caller 传入的 workingDir 校验失败时用它兜底——
   * 输入队列崩溃快照等缓存的 createOpts 可能内嵌已被启动 sweep 改写掉的老路径。
   */
  readSessionWorkingDirFromDb(sessionId: string): Promise<string | null>;
  /**
   * 区分「没有这一行」与「行在但 working_dir 被显式清空」：DB 返回空目录时,
   * lazy-create 用它判断能不能沿用 caller 快照（行在=DB 说这个会话没有目录）。
   */
  readSessionWorkingDirState?(
    sessionId: string,
  ): Promise<{ exists: boolean; workingDir: string | null }>;
  isOrcaMcpHydrated(sessionId: string): boolean;
  buildCreateOptsWithStderr(opts: CreateOpts): CreateOpts;
  synthesizeOrcaVendorOptionsFromDb(sessionId: string, opts: CreateOpts): Promise<boolean>;
  readSessionExtraDirsFromDb(sessionId: string): Promise<string[]>;
  readSessionWritableDirsFromDb?(sessionId: string): Promise<string[]>;
  withRehydrateCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  bootstrapSession(opts: CreateOpts, assertStartupCurrent?: () => void, recovery?: SharedReconnectRecovery): Promise<{
    session: MakerSendTransactionSession;
    didInjectOrcaInstructions: boolean;
    didInjectProjectContext: boolean;
  }>;
  captureSharedReconnectRecovery?(session: MakerSendTransactionSession): {
    signal: AbortSignal;
    isCurrent(): boolean;
    close(): Promise<boolean>;
    captureOffer<T>(send: () => Promise<T>, evidence?: SharedReconnectSendEvidence, replacement?: boolean): Promise<T>;
    takeOffer(error: unknown): (() => void) | undefined;
    dispose(): void;
  } | undefined;
  onSharedReconnectClaimed?(sessionId: string, clientId: string): void;
  onSharedReconnectFailed?(sessionId: string, runId: string, error: unknown, stopped?: true): void;
  onSharedReconnectFinished?(sessionId: string, clientId: string): void;
  markOrcaRoleIfNeeded(
    sessionId: string,
    role: 'lead' | 'worker' | null | undefined,
  ): Promise<void>;
  broadcastSessionCreated(sessionId: string): void;
  prepareSendUserMessage(sessionId: string, message: unknown, replay?: typeof ACCEPTED_ATTACHMENT_REPLAY): Promise<IpcUserMessage>;
  /**
   * Direct device-link sends may carry OSS attachment references that need to
   * become local paths before normalization. Keep this after the transaction's
   * session/workdir preflight so rejected sends do not materialize local copies.
   */
  materializeDirectSendOssAttachments?: (
    sessionId: string,
    message: unknown,
    sendOpts: unknown,
  ) => Promise<{
    message: unknown;
    sendOpts: unknown;
    cleanupAfterAcceptance?: () => void;
    cleanupBeforeAcceptance?: () => void | Promise<void>;
    cleanupLocalMaterialization?: () => void | Promise<void>;
  }>;
  createDbMessage(
    sessionId: string,
    message: {
      clientId: string;
      role: 'user';
      content: unknown;
      agentMeta: Record<string, unknown>;
      createdAt?: number;
    },
    opts?: {
      shouldBroadcast?: () => boolean;
      expectedClearBoundaryMs?: number | null;
      /** Main-only identity for the recovery registered by this exact write. */
      ownReconnectRecoverySignal?: AbortSignal;
    },
  ): Promise<unknown>;
  /** Resolve the actual /learn Skill winner once for this exact dispatch. */
  captureCindyLearnInvocation?: (
    session: MakerSendTransactionSession,
    persistedContent: unknown,
    dispatchedText: string,
  ) => Promise<CindyLearnInvocationGrant | null>;
  /** Hide a user row that lost a clear race after accepted persistence. */
  rewindPersistedUserMessageAfterClear?: (sessionId: string, clientId: string) => Promise<void>;
  /** Check the clear token captured at the start of this send. */
  isClearBoundaryCurrent?: (
    sessionId: string,
    expected: number | null,
    expectedGeneration?: number,
  ) => boolean;
  /** 把 Pi 原生 user entry id 补到已落库的 Cindy user 行，供会话树恢复附件。 */
  linkPiUserEntry?(sessionId: string, clientId: string, piEntryId: string): Promise<boolean | void>;
  readPiUserEntry?(sessionId: string, clientId: string): Promise<string | undefined>;
  beforeDispatchDirectUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  /** Capture product lifecycle state before async preparation; commit only at vendor dispatch. */
  prepareProductTurn?: (sessionId: string) => (() => void) | undefined;
  /** Synchronous final fence immediately before Session.send enters vendor code. */
  assertBeforeVendorDispatch?: (sessionId: string, sendOpts: unknown, scheduled: boolean) => void;
  /** Launcher-owned durable startup fence. A failed write must prevent provider
   * startup so an uncertain turn cannot be replayed after a Host restart.
   * Desktop omits this port and retains its existing event-driven lifecycle. */
  beforeProviderStart?: (sessionId: string, sendOpts: unknown) => Promise<void>;
  /** Validate a consumed quota wait after acceptance/vision and before vendor dispatch. */
  assertQuotaContinuation?: (sessionId: string, sendOpts: unknown) => Promise<void>;
  onUndispatchedDirectUserTurn?: (sessionId: string) => void;
  ackInterruptedTurnDispatched?: (sessionId: string, endedAt: number) => void | Promise<void>;
  previewUserPrompt?(
    session: { id: string; agentKind?: unknown; workDir?: unknown; workspaceKind?: unknown },
    content: unknown,
    options: { source: string; clientId?: string },
  ): void;
  dispatchUserPromptPreview?(sessionId: string, clientId: string | undefined): void;
  commitUserPromptPreview?(sessionId: string, clientId: string | undefined): void;
  rollbackUserPromptPreview?(sessionId: string, clientId: string | undefined, source: string): void;
  isSessionRunningError(err: unknown): boolean;
  /**
   * session-agent-switch:lazy-create 前用 DB 行(真源)校正 createOpts。
   * 切换后 renderer/队列里可能残留旧 agentKind / 旧 resumeSessionId 的 createOpts,
   * 用它 spawn 会把消息发回旧引擎且丢交接注入;此钩子读 sessions 行,发现漂移时
   * 原地覆写 agentKind/model/resumeSessionId/providerId。undefined = 不校正(测试用)。
   */
  reconcileCreateOptsWithDb?(sessionId: string, createOpts: CreateOpts): Promise<void>;
  /**
   * session-agent-switch:turn 运行中登记的切换意图在**发送时刻**执行(先于
   * getSession——apply 会 close 旧引擎,随后本事务按 DB 新值 lazy-create 新引擎,
   * 交接注入走下面的 pending handoff 通道)。apply 内部自查 turn 空闲,仍在跑则
   * 保留意图本次不动。undefined = 不启用(测试最小 harness)。`signal` 是这次发送的取消信号：
   * 供应商组在这里等原电脑恢复时，发送被停止就不再等、不再换电脑。
   */
  applyPendingAgentSwitch?(sessionId: string, options?: {
    signal?: AbortSignal;
    scheduled?: boolean;
    clientId?: string;
    nextInputChars?: number;
    hasImages?: boolean;
    autoResume?: boolean;
  }): Promise<void>;
  onModelDispatched?(sessionId: string, clientId: string): void;
  /**
   * 发送前换窗:必须在 getSession 之前。prepare 会关掉不健康的 live handle,
   * 随后本事务按空 session 走 lazy-create,避免 peek 之后对已关闭对象 send。
   */
  prepareUnhealthySession?(sessionId: string, retry?: { userClientId: string; onHandoff(full: string, forRetry: string): void }): Promise<boolean | void>;
  /** Retire external ownership before selecting a runtime or applying a route. */
  prepareExternalInput?(sessionId: string): Promise<void>;
  /** Restore durable task status before route changes or native session resume. */
  restoreArchivedSessionForSend?(sessionId: string): Promise<void>;
  /**
   * session-agent-switch:pending 交接读取(agentHandoff 注册表)。命中时把交接
   * 文本前置进 wire payload(不影响 persistUserMessage 落库显示内容),并在
   * dispatch 跨过不可逆边界(accepted)后 consume;未 accepted / 抛错保留 pending。
   * 原生命令不附带交接，也不消费；留到下一条可注入上下文的消息。
   */
  peekPendingHandoff?(sessionId: string, retryClientId?: string): Promise<string | null>;
  consumePendingHandoff?(sessionId: string): void;
  peekWorkingDirectoryRecoveryNote?(sessionId: string, workingDir: string): string | null;
  readWorkingDirectoryRecoveryCreateOpts(sessionId: string): Promise<CreateOpts>;
  consumeWorkingDirectoryRecoveryNote?(sessionId: string, note: string): void;
  /**
   * 计划对账:会话里若有待处理计划,返回一段只进 wire payload 的指示文本。
   * sealedTurnId 只用于已完成计划的一次性保护,跨过 accepted 后才消费。
   */
  peekPlanReconcileNote?(sessionId: string): Promise<{
    note: string;
    sealedTurnId?: string;
  } | null>;
  consumeSealedPlanReconcileNote?(sessionId: string, turnId: string): void | Promise<void>;
  /**
   * 目标状态说明:会话没有运行中的目标、上一条回复却仍以 goal_status 裁决块收尾时,
   * 返回一段只进 wire payload 的说明(见 goal-host/inactiveNote.ts);无需注入返回 null。
   */
  peekGoalInactiveNote?(sessionId: string): Promise<string | null>;
  /**
   * 本次调用是否来自手机控制端(缺省 = 否)。**纯体验分流,不是安全判据。**
   *
   * 注入而非直接 import `isMobileControllerInvoke`,是为了可单测(同
   * newMakerWorktreePreferenceHandler 把 isDeviceLinkInvoke 做成 deps 的写法)。
   *
   * ⚠️ 判据里的平台值是**对端设备在 hello 帧自报**的(经 presence 广播进本机缓存),
   * 本仓没有服务端校验 —— 一台改过的同账号已配对设备可以声称自己是手机。它的唯一
   * 后果是多追加一段体验说明,所以够用;但不得据它放行权限或跳过任何校验。
   * 完整可信度说明见 device-link/invoke-context.ts。
   */
  isMobileClientInvoke?(): boolean;
  /**
   * 被控电脑自身的 device-link 身份(id + 名字),写进 `[客户端说明]` 的「本机」。
   * 缺省时说明只写控制端设备。
   */
  readHostDeviceIdentity?(): MessageSourceHostDevice;
  /**
   * Host-owned task source, read from persistence. Scoped task instructions go only
   * into the wire message; the composer and saved user text remain unchanged.
   */
  readTaskSource?(sessionId: string): Promise<string | null>;
  /**
   * 伙伴私聊引用回复的 `[引用说明]`:按落库内容里的 `replyQuote` 从库里重读原消息;没有引用时为 null。
   * 逐条都要带(陈述的是「本条」引用了什么),不进 wireNoteMemory 去重。
   */
  readReplyQuoteNote?(sessionId: string, persistedContent: string | undefined): Promise<PrivateChatContext | null>;
  /**
   * 私聊话题的 `[话题说明]`(话题开在主对话的哪条消息上);不是私聊话题时为 null。
   * 与 `[客户端说明]` 同层,只进 wire 消息。
   */
  readBotThreadNote?(sessionId: string): Promise<PrivateChatContext | null>;
  /** The owner's message closed a waiting 代输入 card: the agent hears it here, with no turn of its own. */
  readInputHandoffOwnerNote?(sessionId: string): string | null;
  inputHandoffOwnerNoteDelivered?(sessionId: string): void;
  /**
   * 逐轮环境说明去重(见 wireNoteMemory.ts):返回本轮真正要前置的段;与上一次已被
   * 引擎接受的内容相同的段不再重复。`force` 在交接首条(原生上下文刚重建)时整体重发。
   * 缺省(未注入)= 每轮全发,行为与旧版一致。
   */
  planRepeatableWireNotes?(
    sessionId: string,
    notes: RepeatableWireNotes,
    opts: { force: boolean },
  ): WireNotePlan;
  log: MakerSendTransactionLog;
  workdirDiagnostics?: WorkdirDiagnosticLogger;
}

export interface MakerSendTransaction {
  sendToAgentAccepted(
    sessionId: unknown,
    message: unknown,
    createOpts?: unknown,
    sendOpts?: unknown,
  ): Promise<DesktopMakerSendResult>;
  /**
   * Start the Agent runtime the next send would otherwise start lazily, using
   * the same bootstrap path. `createOpts` must already be reconciled with the
   * task row. Returns false when a runtime already exists or startup failed;
   * the next send then follows its normal path.
   */
  preparePiSkillRuntime(
    sessionId: string, workingDir: string, preferences: Pick<CreateOpts, 'userPrompt' | 'makerMemoryEnabled'>,
    assertStartupCurrent?: () => void,
  ): Promise<void>;
  prewarmSession(sessionId: string, createOpts: CreateOpts): Promise<boolean>;
  /**
   * Main-side senders that reach an idle live session without this transaction (Orca
   * inter-agent delivery) call this first, so a session that became an Orca Lead/Worker
   * while its runtime was already up starts the turn with its Orca instructions and
   * tools, as a user send would. Returns true only when the runtime was rebuilt; on
   * false the caller re-reads the live session and continues.
   */
  hydrateActiveOrcaSession(sessionId: string, createOpts: CreateOpts): Promise<boolean>;
}

type ResolveSessionResult =
  | { kind: 'session'; session: MakerSendTransactionSession }
  | { kind: 'failure'; result: DesktopMakerSendResult };

export interface SharedReconnectRecovery {
  error: unknown;
  clientId: string;
  shareDeviceId: string;
  expectedClearBoundaryMs?: number | null;
  signal?: AbortSignal;
  runtimeContext?: string;
  onReplacementSession(session: MakerSendTransactionSession): void;
  onScheduledModesChanged(): void;
  onDispatching(): void;
  onDispatched?(): void;
  observeSend?: {
    evidence: SharedReconnectSendEvidence;
    run<T>(send: () => Promise<T>): Promise<T>;
  };
  offer(): void;
  assertCurrent(): void;
}

function readPersistUserMessageOption(sendOpts: MakerSendOptions): {
  [AUTO_REVIEW_SOURCE_CONTENT]?: string;
  [FORWARDED_REQUEST_RECEIPT]?: AgentInputQueuedMessage['autoReviewUserText'];
  botTaskCoordination?: AgentInputQueuedMessage['botTaskCoordination'];
  sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
  silentInput?: true;
  sourcePlugin?: AgentInputQueuedMessage['sourcePlugin'];
  clientId: string;
  content: unknown;
  agentFacingWireContent?: IpcUserMessage;
  sdkSessionId?: string;
  delivery?: 'turn' | 'steer';
  autoResume?: boolean;
  autoResumeInfo?: Record<string, unknown>;
  recoveryCheckpoint?: Record<string, unknown>;
  origin?: Record<string, unknown>;
  shouldBroadcast?: () => boolean;
  onPersisting?: () => void;
  onPersisted?: (signal?: AbortSignal) => void | Promise<void>;
  onPersistFailed?: () => void;
  expectedClearBoundaryMs?: number | null;
  expectedInputGeneration?: number;
} | null {
  const persist = sendOpts.persistUserMessage;
  if (!persist || typeof persist.clientId !== 'string') return null;
  const sourcePlugin = readWireSourcePlugin(persist.sourcePlugin);
  return {
    ...(Object.hasOwn(persist, AUTO_REVIEW_SOURCE_CONTENT) ? { [AUTO_REVIEW_SOURCE_CONTENT]: typeof persist[AUTO_REVIEW_SOURCE_CONTENT] === 'string' ? persist[AUTO_REVIEW_SOURCE_CONTENT] : undefined } : {}),
    ...(persist[FORWARDED_REQUEST_RECEIPT] && typeof persist[FORWARDED_REQUEST_RECEIPT] === 'object' ? { [FORWARDED_REQUEST_RECEIPT]: persist[FORWARDED_REQUEST_RECEIPT] } : {}),
    ...(persist.botTaskCoordination ? { botTaskCoordination: persist.botTaskCoordination } : {}),
    ...(persist.sharedTaskAuthor ? { sharedTaskAuthor: persist.sharedTaskAuthor } : {}),
    ...(persist.silentInput === true ? { silentInput: true as const } : {}),
    ...(sourcePlugin ? { sourcePlugin } : {}),
    clientId: persist.clientId,
    content: persist.content,
    ...(persist.agentFacingWireContent && typeof persist.agentFacingWireContent === 'object'
      ? { agentFacingWireContent: persist.agentFacingWireContent as IpcUserMessage }
      : {}),
    ...(typeof persist.sdkSessionId === 'string' ? { sdkSessionId: persist.sdkSessionId } : {}),
    ...(persist.autoResume === true ? { autoResume: true as const } : {}),
    ...(persist.autoResumeInfo && typeof persist.autoResumeInfo === 'object'
      ? { autoResumeInfo: persist.autoResumeInfo as Record<string, unknown> }
      : {}),
    ...(persist.recoveryCheckpoint && typeof persist.recoveryCheckpoint === 'object'
      ? { recoveryCheckpoint: persist.recoveryCheckpoint as Record<string, unknown> }
      : {}),
    ...(persist.origin && typeof persist.origin === 'object' && !Array.isArray(persist.origin)
      ? { origin: persist.origin as Record<string, unknown> }
      : {}),
    ...(persist.delivery === 'turn' || persist.delivery === 'steer'
      ? { delivery: persist.delivery }
      : {}),
    ...(typeof persist.shouldBroadcast === 'function'
      ? { shouldBroadcast: persist.shouldBroadcast as () => boolean }
      : {}),
    ...(typeof persist.onPersisting === 'function'
      ? { onPersisting: persist.onPersisting as () => void }
      : {}),
    ...(typeof persist.onPersisted === 'function'
      ? { onPersisted: persist.onPersisted as (signal?: AbortSignal) => void | Promise<void> }
      : {}),
    ...(typeof persist.onPersistFailed === 'function'
      ? { onPersistFailed: persist.onPersistFailed as () => void }
      : {}),
    ...(persist.expectedClearBoundaryMs === null ||
    (typeof persist.expectedClearBoundaryMs === 'number' &&
      Number.isFinite(persist.expectedClearBoundaryMs) &&
      persist.expectedClearBoundaryMs >= 0)
      ? { expectedClearBoundaryMs: persist.expectedClearBoundaryMs as number | null }
      : {}),
    ...(typeof persist.expectedInputGeneration === 'number' &&
    Number.isSafeInteger(persist.expectedInputGeneration) &&
    persist.expectedInputGeneration >= 0
      ? { expectedInputGeneration: persist.expectedInputGeneration }
      : {}),
  };
}

/** Validate the same Main-owned receipt for each history row independently. */
function readDesktopQueueSendContext(
  persistUserMessage: ReturnType<typeof readPersistUserMessageOption>,
  so: MakerSendOptions,
): MainOwnedSendContext | undefined {
  const trustedDesktopQueueReceipt = readTrustedDesktopQueueReceipt(persistUserMessage);
  return trustedDesktopQueueReceipt !== undefined &&
    trustedDesktopQueueReceipt.clientId === persistUserMessage?.clientId &&
    trustedDesktopQueueReceipt.persistedContent === persistUserMessage?.content &&
    persistUserMessage.agentFacingWireContent !== undefined &&
    extractIpcUserMessageText(persistUserMessage.agentFacingWireContent) === trustedDesktopQueueReceipt.text &&
    !containsManagedAttachment(persistUserMessage?.content) &&
    !containsManagedAttachment(persistUserMessage.agentFacingWireContent) &&
    !persistUserMessage?.autoResume &&
    !so.origin &&
    !so.fromMobileClient
      ? { origin: { kind: 'desktop' as const }, rawChannelText: trustedDesktopQueueReceipt.text }
      : undefined;
}

function normalizeExpectedClearBoundary(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

function normalizeExpectedInputGeneration(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

export function containsManagedAttachment(value: unknown): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
    try {
      return containsManagedAttachment(JSON.parse(trimmed) as unknown);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) {
    return value.some((item) => {
      if (typeof item !== 'object' || item === null) return false;
      const block = item as Record<string, unknown>;
      return (
        block.type === 'image' || block.type === 'file' || containsManagedAttachment(block.content)
      );
    });
  }
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (Array.isArray(record.images) && record.images.length > 0) ||
    (Array.isArray(record.files) && record.files.length > 0) ||
    containsManagedAttachment(record.content)
  );
}

/**
 * 普通 maker:send 的产品事务。
 *
 * 保持老链路 lazy-create 语义：第一次发送时才 spawn SDK；调用方可带 createOpts，
 * 让事务在内存里找不到 session 时创建或恢复会话。
 *
 * 事务契约：只有返回 accepted=true 才表示 vendor dispatch 已跨过不可逆边界。
 * lazy-create 失败、cwd 缺失、附件归一化失败、throwOnStartFailure 下的 vendor
 * turn/start 失败、或输入队列关闭，都必须在 accepted=true 前拒绝或返回
 * accepted=false，让调用方按未派发状态回滚。不要新增“先 emit error 再静默
 * return”的路径，除非同步更新 queue / bubble / DB / dispatch 状态协议。
 */
function stoppedSubscriptionAdmission(error: unknown) {
  if (!(error instanceof AgentStartupStoppedError) || !(error.cause instanceof Error)) return;
  if (error.cause.message.startsWith('[SUBSCRIPTION_ACCOUNT_LIMITED]')) return 'subscription-account-limited';
  if (error.cause.message.startsWith('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]')) return 'subscription-account-unavailable';
}

function extractWireTextForSessionRefCheck(message: HandoffWireMessage): string {
  if (typeof message === 'string') return message;
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export function attachSessionReferenceReadNoteToWireMessage(
  message: HandoffWireMessage,
  opts: { sessionReadHint?: AgentSessionReadHint; disabled?: boolean },
): HandoffWireMessage {
  if (opts.disabled || !opts.sessionReadHint) return message;
  const note = buildLateSessionReferenceReadNote(extractWireTextForSessionRefCheck(message), opts.sessionReadHint);
  return note
    ? appendNoteToMakerUserMessage(message as AgentInputMakerMessage, note) as HandoffWireMessage
    : message;
}

export function createMakerSendTransaction(deps: MakerSendTransactionDeps): MakerSendTransaction {
  async function loadExtraDirsIfNeeded(
    sessionId: string,
    opts: CreateOpts,
    source: 'lazy-create' | 'active-session-rehydrate',
  ): Promise<void> {
    if (opts.extraDirs === undefined) {
      try {
        const row = await deps.readSessionExtraDirsFromDb(sessionId);
        if (row.length > 0) {
          Object.assign(opts, directoryGrantsForRuntime(row));
        }
      } catch (err) {
        deps.log.warn(`${source}: read extra_dirs from DB failed (non-fatal)`, {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (opts.writableDirs === undefined) {
      try {
        const row = (await deps.readSessionWritableDirsFromDb?.(sessionId)) ?? [];
        if (row.length > 0) opts.writableDirs = row;
      } catch (err) {
        deps.log.warn(`${source}: read writable_dirs from DB failed (non-fatal)`, {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * workDir 校验 + DB 权威值兜底。caller 传入的 createOpts.workingDir 可能是缓存的
   * 陈旧值(典型:输入队列崩溃快照在启动 sweep 改写 DB 之前入的库,回放时仍内嵌老
   * 路径,2026-07-20 实报;用户把任务移动到别的项目后,排队/重试项里内嵌的还是旧
   * 目录,2026-09-13 实报)。两条调用路径的权威不同:
   *   - lazy-create(preferDbWorkingDir=true):没有活 runtime,DB 行是唯一真源 ——
   *     快照与 DB 不一致时**无条件**采纳 DB 值再校验。只在旧目录缺失时才回退不够:
   *     用户移动到别的项目后旧目录通常还在,校验会通过,新 runtime 就在旧 cwd 启动,
   *     与「移动时关闭 runtime、下一次 send 以新目录 lazy resume」的契约矛盾。
   *   - rehydrate(默认):调用方(recovery / orca)已显式决定目标目录(可能是
   *     workingDirectoryRecovery 选定的 fallback),DB 只在 caller 目录不可用时兜底,
   *     不能无条件改回 DB。
   * 采纳是 fail-closed 的:lazy-create 采纳 DB 值后,caller 快照不再作为回退腿 ——
   * DB 目录不可用时走 checkWorkDirExists 的恢复流程(worktree restore / recovery
   * fallback / 必要时 mkdir 普通目录),都失败才报 WORKDIR_MISSING,不允许因为
   * "caller 快照里那个目录还在"就把会话留在旧 cwd。
   * 存在兜底候选时首检静默,避免"先弹错误横幅再静默成功"的假错误。
   */
  async function ensureWorkDirWithDbFallback(
    sessionId: string,
    createOpts: CreateOpts,
    opts?: { preferDbWorkingDir?: boolean },
  ): Promise<boolean> {
    const dbDir = await deps.readSessionWorkingDirFromDb(sessionId).catch((error) => {
      deps.workdirDiagnostics?.warn('workdir DB lookup failed', {
        ...workdirDiagnosticContext(sessionId, createOpts.workingDir), source: 'bootstrap',
        code: workdirDiagnosticErrorCode(error),
      });
      return null;
    });
    if (
      opts?.preferDbWorkingDir &&
      !dbDir &&
      !createOpts.remoteHostId &&
      createOpts.workingDir &&
      deps.readSessionWorkingDirState
    ) {
      // DB 行存在但 working_dir 已被清空：DB 明确说这个会话没有目录，排队/重试快照
      // 里的旧目录不能把它复活 —— 否则又是「库里没有目录、runtime 却在旧项目里跑」。
      // 行不存在（首次 lazy-create）时才沿用 caller 快照。
      const state = await deps.readSessionWorkingDirState(sessionId).catch(() => null);
      if (state?.exists) {
        deps.log.warn('send: lazy-create dropped stale caller workingDir because DB row has none', {
          sessionId,
          staleWorkingDir: createOpts.workingDir,
        });
        return false;
      }
    }
    // A queued runtime cwd may be a recovery directory from a previous process.
    // Start from the durable binding so the new process retries Git restoration
    // and, if still unavailable, supplies a fresh recovery note. In-process
    // recovery.resolve continues to preserve the already selected fallback.
    if (!createOpts.remoteHostId && createOpts.workingDir &&
      deps.isPersistedWorktreeFallback?.(createOpts.workingDir)) {
      if (!dbDir) return false;
      createOpts.workingDir = dbDir;
    }
    if (opts?.preferDbWorkingDir && dbDir && dbDir !== createOpts.workingDir) {
      const adopted = createOpts.remoteHostId
        ? dbDir
        : deps.resolveRecoveredWorkingDir?.(sessionId, dbDir) ?? dbDir;
      if (adopted !== createOpts.workingDir) {
        deps.log.info('send: lazy-create adopted DB working_dir over stale caller snapshot', {
          sessionId,
          staleWorkingDir: createOpts.workingDir,
          workingDir: adopted,
        });
        createOpts.workingDir = adopted;
      }
    }
    const fallbackDir = dbDir && dbDir !== createOpts.workingDir ? dbDir : null;
    if (fallbackDir) deps.workdirDiagnostics?.info('workdir DB fallback candidate', {
      ...workdirDiagnosticContext(sessionId, createOpts.workingDir), source: 'bootstrap',
      dbDirectoryRef: workdirDiagnosticId(fallbackDir),
      sameNormalizedDirectory: normalizeWorkingDirForStorage(fallbackDir) === normalizeWorkingDirForStorage(createOpts.workingDir),
    });
    const ok = fallbackDir
      ? await deps.checkWorkDirExists(
          sessionId,
          createOpts.workingDir,
          createOpts.agentKind,
          createOpts.remoteHostId,
          { suppressMissingBroadcast: true },
        )
      : await deps.checkWorkDirExists(
          sessionId,
          createOpts.workingDir,
          createOpts.agentKind,
          createOpts.remoteHostId,
        );
    if (ok) {
      if (!createOpts.remoteHostId && createOpts.workingDir) {
        createOpts.workingDir = deps.resolveRecoveredWorkingDir?.(sessionId, createOpts.workingDir) ?? createOpts.workingDir;
      }
      return true;
    }
    if (!fallbackDir) return false;
    const okDb = await deps.checkWorkDirExists(
      sessionId,
      fallbackDir,
      createOpts.agentKind,
      createOpts.remoteHostId,
    );
    if (!okDb) return false;
    deps.log.info('send: adopted DB working_dir over stale caller createOpts', {
      sessionId,
      staleWorkingDir: createOpts.workingDir,
      workingDir: fallbackDir,
    });
    createOpts.workingDir = createOpts.remoteHostId ? fallbackDir :
      deps.resolveRecoveredWorkingDir?.(sessionId, fallbackDir) ?? fallbackDir;
    return true;
  }

  /**
   * 持久化 working_dir 是否真实可用。普通目录用纯 stat(不做 recovery / mkdir / 广播);
   * 托管 worktree 用 send 侧同一套就绪判定 —— "目录存在"不等于 ready(git worktree add
   * 后快照 apply 未完成、上一轮 apply 冲突会故意留目录并阻塞),普通 stat 会把这种目录
   * 当可用,先关掉旧 runtime 再在重建时报 WORKDIR_MISSING。就绪检查只做 worktree
   * restore / liveness,不会为普通目录 mkdir。
   * 已被 workingDirectoryRecovery 接管的目录(resolve 返回 fallback)一律不算 ——
   * session 的文件在 fallback 里,继续留在那里才符合恢复语义。
   */
  async function isUsablePersistedWorkingDir(
    sessionId: string,
    workingDir: string,
    agentKind: EngineKind,
    remoteHostId: string | null | undefined,
  ): Promise<boolean> {
    const resolved = deps.resolveRecoveredWorkingDir?.(sessionId, workingDir) ?? workingDir;
    if (resolved !== workingDir) return false;
    const normalized = normalizeWorkingDirForStorage(workingDir) ?? workingDir;
    if (getManagedWorktreeBasePath(normalized) !== null) {
      return deps.checkWorkDirExists(sessionId, workingDir, agentKind, remoteHostId, {
        suppressMissingBroadcast: true,
      });
    }
    try {
      return (await deps.statDirectory(workingDir)).isDirectory();
    } catch {
      return false;
    }
  }

  async function rehydrateActiveSession(
    sessionId: string,
    createOpts: CreateOpts,
    fromDeviceLinkClient: boolean,
    reason: 'orca' | 'workdir' = 'orca',
  ): Promise<ResolveSessionResult> {
    const okRehydrate = await ensureWorkDirWithDbFallback(sessionId, createOpts);
    if (!okRehydrate) {
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'WORKDIR_MISSING',
            `working directory is missing for session ${sessionId}`,
          ),
        ),
      };
    }
    await loadExtraDirsIfNeeded(sessionId, createOpts, 'active-session-rehydrate');
    try {
      if (reason === 'workdir') {
        await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, createOpts);
      }
      // 关旧 runtime 前先按 DB 权威口径对账执行字段(与 lazy-create 同源):caller /
      // 队列的 createOpts 快照常不带 resumeSessionId(或带旧引擎的陈旧值),直接
      // close+bootstrap 会启动一个没有旧 transcript 的全新原生会话(#2882:Pi 会话
      // 中途 start_team 后丢失全部对话历史)。DB 读失败时 reconcile 抛错 → 落入下方
      // REHYDRATE_FAILED,此时尚未 closeSession,旧 runtime 不受损。
      await deps.reconcileCreateOptsWithDb?.(sessionId, createOpts);
      if (reason === 'workdir') await deps.preflightBotRuntimeResources(createOpts);
      // A newly created device-link Codex Lead has a real sdk_session_id as soon as
      // thread/start returns, but that id is not resumable until a provider turn
      // is accepted. The live Session is the only trustworthy local evidence at
      // this boundary: generation 0 means no turn crossed provider acceptance.
      // Keep the historical DB resume path for non-Orca sessions, workers, and
      // already-used Leads.
      if (
        fromDeviceLinkClient &&
        createOpts.agentKind === 'codex' &&
        createOpts.orcaRole === 'lead' &&
        createOpts.resumeSessionId &&
        oldSessionCodexThreadMayHaveRollout(deps.getSession(sessionId)) === false
      ) {
        createOpts.resumeSessionId = undefined;
        deps.log.info('send: fresh remote Codex Lead rehydrate starts a new thread', {
          evidence: 'no-provider-turn-accepted',
        });
      }
      const session = await deps.withRehydrateCloseSuppressed(sessionId, async () => {
        await deps.closeSession(sessionId);
        // Rebuild the SDK handle with the repaired cwd and current MCP options.
        createOpts.preserveStartupStoppedError = true;
        // Rebuilding the receiver is Host runtime work, not another mutation by
        // the sender's admitting turn. Account/startup fences remain inside
        // bootstrap; the queued input keeps its own per-message delivery guard.
        const {
          session: newSess,
          didInjectOrcaInstructions,
          didInjectProjectContext,
        } = await runTaskActionRequest(() => deps.bootstrapSession(createOpts));
        await deps.markOrcaRoleIfNeeded(newSess.id, createOpts.orcaRole);
        deps.log.info('send: rehydrate active session', {
          sessionId,
          reason,
          agentKind: createOpts.agentKind,
          usedOrcaInstructions: didInjectOrcaInstructions,
          usedProjectContext: didInjectProjectContext,
          extraDirsCount: createOpts.extraDirs?.length ?? 0,
        });
        return newSess;
      });
      return { kind: 'session', session };
    } catch (startupError) {
      // Preserve the old error shape for other failures. Only an explicitly
      // stopped bootstrap proves this input never reached native execution.
      const err = startupError instanceof AgentStartupStoppedError ? startupError.cause : startupError;
      if (startupError instanceof AgentStartupStoppedError && err instanceof CodexAccountReadDeferred) {
        return { kind: 'failure', result: toCompatibleMakerSendResult(
          createHostSendFailure('REHYDRATE_FAILED', err.message, { accountReadRetryAt: err.retryAt }),
        ) };
      }
      const admission = stoppedSubscriptionAdmission(startupError);
      if (admission && err instanceof Error) {
        return { kind: 'failure', result: toCompatibleMakerSendResult(
          createHostSendFailure('REHYDRATE_FAILED', err.message, { startupAdmission: admission }),
        ) };
      }
      // Let the input coordinator own verified group quota waits; generic host
      // failure results would erase the structured reset time before it sees it.
      if (err instanceof ProviderGroupUsageLimitError) throw err;
      if (isCredentialModeSwitchBusyError(err)) {
        // 不映射成 SESSION_RUNNING:那会命中输入协调器的静默无限重试(250ms 一次),
        // 用户看到消息永远排队(2026-07-03 实报)。CREDENTIAL_SWITCH_BUSY 由协调器
        // 转成**可见等待态**(队首保留 + 挡路会话 turn 结束自动重发,可从队列删除
        // 取消);busySessionIds 供事件驱动唤醒与 renderer 展示挡路会话。
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('CREDENTIAL_SWITCH_BUSY', err.message, {
              busySessionIds: err.sessionIds,
            }),
          ),
        };
      }
      if (err instanceof CodexResumePreparationBlockedError) {
        deps.log.warn('send: Codex resume preparation blocked during rehydrate', {
          sessionId,
          error: err.message,
        });
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('REHYDRATE_FAILED', CODEX_RESUME_NOT_READY_WIRE_MESSAGE),
          ),
        };
      }
      const replayScope = readStartupReplayScope(startupError);
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'REHYDRATE_FAILED',
            err instanceof Error ? err.message : 'rehydrate failed',
            replayScope ? { startupReplayScope: replayScope } : undefined,
          ),
        ),
      };
    }
  }

  function oldSessionCodexThreadMayHaveRollout(
    session: MakerSendTransactionSession | null | undefined,
  ): boolean | undefined {
    return session?.codexThreadMayHaveRollout;
  }

  /**
   * A live session that became an Orca Lead/Worker after its runtime started has neither
   * the Orca instructions nor the Orca MCP context yet. Rebuild it before its next turn.
   * Returns null when nothing had to change (already hydrated, not an Orca session, or a
   * turn is running — the caller's running guard owns that case).
   */
  async function hydrateActiveOrcaSessionIfNeeded(
    sess: MakerSendTransactionSession,
    createOpts: CreateOpts,
    fromDeviceLinkClient: boolean,
  ): Promise<ResolveSessionResult | null> {
    const sessionId = sess.id;
    if (deps.isOrcaMcpHydrated(sessionId)) return null;
    // Launch-only preferences (custom prompt, memory, reasoning display) live only on the
    // running handle; callers that rebuild createOpts from the DB do not carry them.
    const startupPreferences = Object.fromEntries(
      Object.entries(sess.hostStartupPreferences ?? {})
        .filter(([key]) => createOpts[key as keyof typeof createOpts] === undefined),
    );
    const co = deps.buildCreateOptsWithStderr({ ...createOpts, ...startupPreferences, id: sessionId });
    const shouldHydrateOrcaMcp = await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, co);
    if (!shouldHydrateOrcaMcp) return null;
    if (sess.isTurnRunning()) {
      deps.log.warn('send: active Orca session needs MCP rehydrate but turn is running', {
        sessionId,
      });
      return null;
    }
    return rehydrateActiveSession(sessionId, co, fromDeviceLinkClient);
  }

  async function lazyCreateSession(
    sessionId: string,
    createOpts: CreateOpts,
    assertStartupCurrent?: () => void,
    recovery?: SharedReconnectRecovery,
  ): Promise<ResolveSessionResult> {
    const okLazy = await ensureWorkDirWithDbFallback(sessionId, createOpts, {
      preferDbWorkingDir: true,
    });
    if (!okLazy) {
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'WORKDIR_MISSING',
            `working directory is missing for session ${sessionId}`,
          ),
        ),
      };
    }
    await deps.synthesizeOrcaVendorOptionsFromDb(sessionId, createOpts);
    await loadExtraDirsIfNeeded(sessionId, createOpts, 'lazy-create');
    assertStartupCurrent?.();
    try {
      createOpts.preserveStartupStoppedError = true;
      // A queued receiver may also need its first runtime after the sender rolled over.
      const {
        session: lazySess,
        didInjectOrcaInstructions,
        didInjectProjectContext,
      } = await runTaskActionRequest(() => recovery
        ? deps.bootstrapSession(createOpts, assertStartupCurrent, recovery)
        : assertStartupCurrent ? deps.bootstrapSession(createOpts, assertStartupCurrent) : deps.bootstrapSession(createOpts));
      await deps.markOrcaRoleIfNeeded(lazySess.id, createOpts.orcaRole);
      deps.broadcastSessionCreated(lazySess.id);
      deps.log.info('send: lazy create-session', {
        sessionId,
        agentKind: createOpts.agentKind,
        model: createOpts.model,
        fastMode: createOpts.fastMode ?? 'default',
        usedOrcaInstructions: didInjectOrcaInstructions,
        usedProjectContext: didInjectProjectContext,
        extraDirsCount: createOpts.extraDirs?.length ?? 0,
      });
      return { kind: 'session', session: lazySess };
    } catch (startupError) {
      assertStartupCurrent?.();
      // Preserve the old error shape for other failures. Only an explicitly
      // stopped bootstrap proves this input never reached native execution.
      const err = startupError instanceof AgentStartupStoppedError ? startupError.cause : startupError;
      if (startupError instanceof AgentStartupStoppedError && err instanceof CodexAccountReadDeferred) {
        return { kind: 'failure', result: toCompatibleMakerSendResult(
          createHostSendFailure('LAZY_CREATE_FAILED', err.message, { accountReadRetryAt: err.retryAt }),
        ) };
      }
      const admission = stoppedSubscriptionAdmission(startupError);
      if (admission && err instanceof Error) {
        return { kind: 'failure', result: toCompatibleMakerSendResult(
          createHostSendFailure('LAZY_CREATE_FAILED', err.message, { startupAdmission: admission }),
        ) };
      }
      // Same boundary as rehydrate: preserve the branded error and its reset data.
      if (err instanceof ProviderGroupUsageLimitError) throw err;
      if (isCredentialModeSwitchBusyError(err)) {
        // 不映射成 SESSION_RUNNING:那会命中输入协调器的静默无限重试(250ms 一次),
        // 用户看到消息永远排队(2026-07-03 实报)。CREDENTIAL_SWITCH_BUSY 由协调器
        // 转成**可见等待态**(队首保留 + 挡路会话 turn 结束自动重发,可从队列删除
        // 取消);busySessionIds 供事件驱动唤醒与 renderer 展示挡路会话。
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('CREDENTIAL_SWITCH_BUSY', err.message, {
              busySessionIds: err.sessionIds,
            }),
          ),
        };
      }
      if (err instanceof CodexResumePreparationBlockedError) {
        deps.log.warn('send: Codex resume preparation blocked during lazy create', {
          sessionId,
          error: err.message,
        });
        return {
          kind: 'failure',
          result: toCompatibleMakerSendResult(
            createHostSendFailure('LAZY_CREATE_FAILED', CODEX_RESUME_NOT_READY_WIRE_MESSAGE),
          ),
        };
      }
      const replayScope = readStartupReplayScope(startupError);
      const remoteAgentDeviceId = !createOpts.remoteHostId && typeof createOpts.agentDeviceId === 'string' && createOpts.agentDeviceId.length > 0
        ? createOpts.agentDeviceId
        : undefined;
      return {
        kind: 'failure',
        result: toCompatibleMakerSendResult(
          createHostSendFailure(
            'LAZY_CREATE_FAILED',
            err instanceof Error ? err.message : 'lazy create failed',
            replayScope || remoteAgentDeviceId
              ? {
                  ...(replayScope ? { startupReplayScope: replayScope } : {}),
                  ...(remoteAgentDeviceId ? { remoteAgentDeviceId } : {}),
                }
              : undefined,
          ),
        ),
      };
    }
  }

  async function rebuildClosingOrErrorSession(
    sessionId: string,
    createOpts: unknown,
    signal: AbortSignal | undefined,
    contextSuffix: string,
    beforeStart?: () => Promise<void>,
  ): Promise<ResolveSessionResult> {
    return deps.withRehydrateCloseSuppressed(sessionId, async () => {
      await beforeStart?.();
      await deps.ensureRemoteReadyForSessionStart({ session: undefined, createOpts });
      if (signal?.aborted) {
        return {
          kind: 'failure' as const,
          result: toCompatibleMakerSendResult(
            toDesktopSessionDispatchOutcome(
              { accepted: false, reason: 'cancelled-before-dispatch' },
              { source: 'maker-ipc', context: `SEND/${sessionId}/${contextSuffix}` },
            ),
          ),
        };
      }
      const co = deps.buildCreateOptsWithStderr({ ...(createOpts as CreateOpts), id: sessionId });
      await deps.reconcileCreateOptsWithDb?.(sessionId, co);
      return lazyCreateSession(sessionId, co);
    });
  }

  return {
    async preparePiSkillRuntime(sessionId, workingDir, preferences, assertStartupCurrent) {
      const opts = await deps.readWorkingDirectoryRecoveryCreateOpts(sessionId);
      assertStartupCurrent?.();
      if (opts.agentKind !== 'pi' || opts.workingDir !== workingDir) {
        throwIpcError('PRECONDITION_FAILED', 'Session engine or working directory changed');
      }
      const live = deps.getSession(sessionId);
      const liveNeedsRebuild = live != null && (live.getStatus?.() === 'error' || isClosingOrClosedSession(live));
      if (live && !liveNeedsRebuild) {
        if (live.agentKind !== 'pi' || live.workDir !== workingDir ||
            (live.agentDeviceId ?? null) !== (opts.agentDeviceId ?? null)) {
          throwIpcError('PRECONDITION_FAILED', 'Running session no longer matches the selected project');
        }
        live.retryFailedRuntimeCapabilityCapture?.();
        return;
      }
      const co = deps.buildCreateOptsWithStderr({ ...opts, ...preferences, id: sessionId });
      const result = liveNeedsRebuild
        ? await deps.withRehydrateCloseSuppressed(sessionId, () => lazyCreateSession(sessionId, co, assertStartupCurrent))
        : await lazyCreateSession(sessionId, co, assertStartupCurrent);
      if (result.kind === 'failure') {
        const outcome = result.result.outcome;
        throwIpcError('PRECONDITION_FAILED', outcome?.kind === 'host-send' ? outcome.message : 'Pi startup failed');
      }
    },
    async prewarmSession(sessionId, createOpts) {
      if (deps.getSession(sessionId)) return false;
      const lazy = await lazyCreateSession(sessionId, createOpts);
      return lazy.kind === 'session';
    },
    async hydrateActiveOrcaSession(sessionId, createOpts) {
      const sess = deps.getSession(sessionId);
      if (!sess) return false;
      const hydrated = await hydrateActiveOrcaSessionIfNeeded(sess, createOpts, false);
      if (sess.agentKind === 'acp' && hydrated?.kind === 'failure') {
        const outcome = hydrated.result.outcome;
        throw new Error(outcome?.kind === 'host-send' ? outcome.message : 'Collaboration tools could not be restored.');
      }
      return hydrated?.kind === 'session';
    },
    async sendToAgentAccepted(
      sessionId,
      message,
      createOpts,
      sendOpts,
    ): Promise<DesktopMakerSendResult> {
      if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
      if (deps.prepareExternalInput) await deps.prepareExternalInput(sessionId);
      const dispatchProductTurn = deps.prepareProductTurn?.(sessionId);
      const requestedSendOpts = { ...((sendOpts ?? {}) as MakerSendOptions) };
      if (!requestedSendOpts.signal?.aborted) {
        await deps.restoreArchivedSessionForSend?.(sessionId);
      }
      const sendOrigin = requestedSendOpts.persistUserMessage?.origin ?? requestedSendOpts.origin;
      const scheduled = !!sendOrigin && typeof sendOrigin === 'object' &&
        (sendOrigin as { kind?: unknown }).kind === 'scheduler';
      const runtimePreparation = deps.prepareRuntimeTurn?.(sessionId,
        requestedSendOpts[AUTO_REVIEW_SOURCE_CONTENT] ?? requestedSendOpts[MAIN_OWNED_SEND_CONTEXT]?.rawChannelText ?? message,
        requestedSendOpts.signal, requestedSendOpts.onRuntimePreparation);
      if (runtimePreparation) {
        const runtime = await runtimePreparation;
        if (runtime.failure && !requestedSendOpts.signal?.aborted) return runtime.failure;
        Object.assign(requestedSendOpts, runtime.options);
      }
      // session-agent-switch:pending 切换在发送时刻生效(用户语义:「消息真正发出
      // 去时才切」)。必须在 getSession 之前——apply 会 close 旧引擎的 live session,
      // 让下方走 lazy-create 按 DB 新值 spawn 新引擎。
      const rawClientId = requestedSendOpts.persistUserMessage?.clientId;
      const clientId = typeof rawClientId === 'string' ? rawClientId : undefined;
      const nextInput = typeof message === 'string' ? message
        : message && typeof message === 'object' && 'content' in message ? message.content : undefined;
      const nextInputChars = (typeof nextInput === 'string' ? nextInput : extractPlainText(nextInput)).length;
      const hasImages = messageContainsImage(message, requestedSendOpts.persistUserMessage?.content);
      const isAutoResume = requestedSendOpts.persistUserMessage?.autoResume === true;
      try {
        await deps.applyPendingAgentSwitch?.(
          sessionId,
          requestedSendOpts.signal || scheduled || clientId || nextInputChars > 0 || hasImages || isAutoResume ? {
            ...(requestedSendOpts.signal ? { signal: requestedSendOpts.signal } : {}),
            ...(scheduled ? { scheduled: true } : {}),
            ...(clientId ? { clientId } : {}),
            ...(nextInputChars > 0 ? { nextInputChars } : {}),
            ...(hasImages ? { hasImages: true } : {}),
            ...(isAutoResume ? { autoResume: true } : {}),
          } : undefined,
        );
      } catch (error) {
        if (!isCredentialModeSwitchBusyError(error)) throw error;
        return toCompatibleMakerSendResult(createHostSendFailure('CREDENTIAL_SWITCH_BUSY', error.message, {
          busySessionIds: error.sessionIds,
        }));
      }
      try {
        const promptPreparation = deps.prepareRuntimePrompt?.(sessionId);
        if (promptPreparation) {
          requestedSendOpts.onRuntimePreparation?.();
          await promptPreparation;
        }
      } catch (error) {
        if (!(error instanceof RuntimePluginControlError) || requestedSendOpts.signal?.aborted) throw error;
        return toCompatibleMakerSendResult(createHostSendFailure(error.action === 'skip' ? 'PLUGIN_TURN_SKIPPED' : 'PLUGIN_TURN_BLOCKED',
          'The selected system prompt provider is unavailable.'));
      }
      // 发送前的准备期间就被停止(如供应商组正在等原电脑恢复)：不再打开会话、不再派发，与 Session 在派发前
      // 收到取消是同一个结果，由调用方按「派发前取消」收尾。
      if (requestedSendOpts.signal?.aborted) {
        return toCompatibleMakerSendResult(
          toDesktopSessionDispatchOutcome(
            { accepted: false, reason: 'cancelled-before-dispatch' },
            { source: 'maker-ipc', context: `SEND/${sessionId}/before-session` },
          ),
        );
      }
      // 普通任务共享后 (有活跃共享或访客来信), 在发送前健康检查之前先登记「别人也能说话」:
      // ACP / Codex 把记忆索引写进原生会话历史, 必须让 prepareUnhealthySession 趁此时按
      // DB 历史重建、清掉旧 sdkSessionId, 避免重启后仍按旧原生会话恢复私人索引
      // (docs/product-rules/cindy-memory.md §7)。
      const sharedTaskGuestTurn = Boolean(requestedSendOpts.persistUserMessage?.sharedTaskAuthor);
      const isSharedTask = sharedTaskGuestTurn || isSessionSharedTaskActive(sessionId);
      if (isSharedTask) {
        noteSharedChannelSession(sessionId);
      }
      let retryHandoff: { full: string; forRetry: string } | undefined;
      const retrySource = requestedSendOpts.persistUserMessage?.automaticReplaySourceClientId;
      await deps.prepareUnhealthySession?.(sessionId, retrySource ? {
        userClientId: retrySource,
        onHandoff: (full, forRetry) => { retryHandoff = { full, forRetry }; },
      } : undefined);
      let sess = deps.getSession(sessionId);
      let awaitingExistingClose = false;
      // Maker keeps a failed or closing Session registered until its real handle
      // cleanup succeeds. Neither is a reusable send target: route through the
      // existing lazy bootstrap path so Maker.createSession() can wait for close
      // (or retry a failed close) and rebuild the handle before dispatching.
      if (sess?.getStatus?.() === 'error') {
        deps.log.info('send: error session requires recovery before dispatch', { sessionId });
        sess = undefined;
        awaitingExistingClose = true;
      } else if (createOpts && isClosingOrClosedSession(sess)) {
        deps.log.info('send: closing session requires rebuild before dispatch', { sessionId });
        sess = undefined;
        awaitingExistingClose = true;
      }
      // 会话中途新增的项目资源(如 openspec init):空闲时经 Maker 以
      // 'runtime-refresh' 回收运行时(session:closed 带刷新原因,IM runner 保留
      // 排队回合),下面的 lazy bootstrap 会重扫重算 argv 后再投递
      // (见 Session.hasRecyclableProjectResourceDrift 的空闲口径说明)。
      // 无 createOpts 的直发/老链路调用无法走 lazy-create 重建,跳过回收按
      // 原运行时投递(维持回收前行为,不把触发消息拒成 NOT_FOUND)。
      if (createOpts && sess?.hasRecyclableProjectResourceDrift?.()) {
        await deps.closeSessionIfCurrent(sessionId);
        deps.log.info('send: project resources drifted, recycling runtime before dispatch', { sessionId });
        sess = undefined;
      }
      // Claude Code / Pi (每次启动重写系统提示词) 以及尚未落盘 sdkSessionId 的预热会话:
      // 若运行中会话启动时仍带着账号级记忆索引, 按 runtime-refresh 回收再按 lazy bootstrap
      // 重建去掉索引 (docs/product-rules/cindy-memory.md §7)。
      if (createOpts && sess && !sess.isTurnRunning() && sharedSessionCarriesAccountIndex(sessionId, isSharedTask)) {
        await deps.closeSessionIfCurrent(sessionId);
        deps.log.info('send: restarted shared task without the account memory index before dispatch', { sessionId });
        sess = undefined;
      }
      if (sess?.isTurnRunning()) {
        throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
      }
      if (awaitingExistingClose && createOpts) {
        // Enter the close-suppression window synchronously before any await so the
        // retiring runtime's status='closed' event cannot abort this send's input
        // boundary or discard workspace/temp attachments while we rebuild.
        const rebuilt = await rebuildClosingOrErrorSession(
          sessionId,
          createOpts,
          requestedSendOpts.signal,
          'before-closing-rebuild',
        );
        if (rebuilt.kind === 'failure') return rebuilt.result;
        return dispatch(
          rebuilt.session,
          message,
          requestedSendOpts,
          sessionId,
          createOpts,
          dispatchProductTurn,
          undefined,
          retryHandoff,
          true,
        );
      }
      await deps.ensureRemoteReadyForSessionStart({ session: sess, createOpts });

      if (sess) {
        // SQLite 里的 working_dir 才是持久真源(启动迁移 / 目录重定位 / 用户移动
        // 会话都会改写它),而活 SDK 可能仍占着旧 cwd。漂移时按下面的规则切到持久
        // 目录:普通目录必须**真实存在**(纯 stat,绝不为它 mkdir 空文件夹 —— 那会丢
        // 掉活 runtime 的上下文);托管 worktree 必须**就绪**(走 send 侧的 restore /
        // liveness 判定,可能补齐/恢复 worktree,但不会丢已有代码与快照)。被
        // workingDirectoryRecovery 的 fallback 接管的目录一律不迁移。
        const dbDir = !sess.remoteHostId
          ? await deps.readSessionWorkingDirFromDb(sessionId).catch((error) => {
              deps.workdirDiagnostics?.warn('workdir DB lookup failed', {
                ...workdirDiagnosticContext(sessionId, sess!.workDir), source: 'live',
                code: workdirDiagnosticErrorCode(error),
              });
              return null;
            })
          : null;
        const fallbackDir = dbDir && dbDir !== sess.workDir ? dbDir : null;
        if (fallbackDir) deps.workdirDiagnostics?.info('workdir DB fallback candidate', {
          ...workdirDiagnosticContext(sessionId, sess.workDir), source: 'live',
          dbDirectoryRef: workdirDiagnosticId(fallbackDir),
          sameNormalizedDirectory: normalizeWorkingDirForStorage(fallbackDir) === normalizeWorkingDirForStorage(sess.workDir),
        });
        const ok = await deps.checkWorkDirExists(
          sessionId,
          sess.workDir,
          sess.agentKind,
          sess.remoteHostId,
          ...(fallbackDir ? [{ suppressMissingBroadcast: true }] : []),
        );
        // 会话移动(移动到项目 / worktree 变更)后旧 runtime 可能仍然活着 —— cc 的
        // 转录迁移 close 是 best-effort,close 失败时移动照常完成。此时 DB 的
        // working_dir 才是任务现在的目录:它**真实存在**(托管 worktree 则要求就绪)
        // 且与 runtime cwd 不一致时,关闭旧 runtime 并按 DB 目录重建;不能等旧目录
        // 消失 —— 旧目录通常还在(2026-09-13 实报:移动后消息仍在旧目录执行)。
        // 仅拼写差异(分隔符 / 尾斜杠 / Windows 大小写)不算漂移,不重建。
        // Claude/Pi keep a process whose cwd can still reference the deleted inode.
        // The pending note also covers recovery performed by an earlier preflight.
        const recoveredDir = !sess.remoteHostId
          ? deps.resolveRecoveredWorkingDir?.(sessionId, sess.workDir) ?? sess.workDir
          : sess.workDir;
        // recovery 语义优先:live 目录已被 fallback 接管(或带 note)时按 fallback
        // 重建,不做 DB 迁移 —— 那批文件在 fallback 里,不能把 session 拉回 DB 路径。
        // 此时也不探测 DB 目录:结果用不上,而托管 worktree 的就绪探测可能触发一次
        // 真实的 worktree restore。
        const liveDirNeedsRecovery =
          recoveredDir !== sess.workDir ||
          ((sess.agentKind === 'claude-code' || sess.agentKind === 'pi') &&
          !!deps.peekWorkingDirectoryRecoveryNote?.(sessionId, sess.workDir));
        // 判漂移比的是「会话现在到底在哪个目录」:DB 值被 workingDirectoryRecovery
        // 接管时文件在 fallback 里,resolve 出来的才是它,而 live 已经就在 fallback
        // 里就不算漂移 —— 否则恢复中的会话会被下面的「目录不可用」判成不能发消息。
        const persistedDir = fallbackDir && !sess.remoteHostId
          ? deps.resolveRecoveredWorkingDir?.(sessionId, fallbackDir) ?? fallbackDir
          : null;
        const persistedDirDrifted =
          !!persistedDir && !workingDirEquals(persistedDir, sess.workDir);
        const persistedDirReady =
          ok && !liveDirNeedsRecovery && persistedDirDrifted
            ? await isUsablePersistedWorkingDir(
                sessionId,
                fallbackDir!,
                sess.agentKind,
                sess.remoteHostId,
              )
            : false;
        const needsCwdRefresh = ok && !sess.remoteHostId &&
          (liveDirNeedsRecovery || persistedDirReady);
        if ((!ok && fallbackDir) || needsCwdRefresh) {
          deps.workdirDiagnostics?.info('workdir runtime refresh requested', {
            ...workdirDiagnosticContext(sessionId, sess.workDir),
            reason: needsCwdRefresh ? 'recovered-directory' : 'db-fallback',
            targetDirectoryRef: workdirDiagnosticId(needsCwdRefresh ? recoveredDir : fallbackDir!),
          });
          const supplied = (createOpts as CreateOpts | undefined) ??
            await deps.readWorkingDirectoryRecoveryCreateOpts(sessionId);
          const startupPreferences = sess.hostStartupPreferences ?? {};
          const preferences = Object.fromEntries(Object.entries(startupPreferences)
            .filter(([key]) => supplied[key as keyof typeof startupPreferences] === undefined));
          const co = deps.buildCreateOptsWithStderr({
            ...supplied,
            ...preferences,
            id: sessionId,
            workingDir: needsCwdRefresh
              ? (liveDirNeedsRecovery ? recoveredDir : fallbackDir!)
              : fallbackDir!,
            agentKind: sess.agentKind,
            remoteHostId: sess.remoteHostId ?? undefined,
          });
          const recovered = await rehydrateActiveSession(
            sessionId,
            co,
            requestedSendOpts.fromDeviceLinkClient === true,
            'workdir',
          );
          deps.workdirDiagnostics?.info('workdir runtime refresh completed', {
            ...workdirDiagnosticContext(sessionId, co.workingDir), outcome: recovered.kind,
          });
          if (recovered.kind === 'failure') return recovered.result;
          sess = recovered.session;
        } else if (!ok) {
          return toCompatibleMakerSendResult(
            createHostSendFailure(
              'WORKDIR_MISSING',
              `working directory is missing for session ${sessionId}`,
            ),
          );
        } else if (persistedDirDrifted) {
          // 会话已经被移到别的目录(DB 是权威),但那个目录当前不可用,而旧 runtime 还活
          // 着:绝不能在旧 cwd 里执行 —— UI 显示新项目、消息却改旧项目,正是本 PR 要消灭的
          // 半移动(2026-09-13 实报的同一类问题)。明确失败,由用户把目录找回来、或再移动
          // 一次会话后重发;这条分支也覆盖「托管 worktree 尚未就绪」与「DB 目录已被
          // recovery 接管但 live 不在 fallback」——两者都不能拿旧目录顶替。
          deps.log.warn('send: persisted working dir unavailable, refusing to send in the live cwd', {
            sessionId,
            liveWorkingDir: sess.workDir,
            persistedWorkingDir: fallbackDir,
          });
          deps.workdirDiagnostics?.warn('workdir send refused: persisted directory unavailable', {
            ...workdirDiagnosticContext(sessionId, fallbackDir!),
            source: 'live',
            liveDirectoryRef: workdirDiagnosticId(sess.workDir),
          });
          return toCompatibleMakerSendResult(
            createHostSendFailure(
              'WORKDIR_MISSING',
              `working directory is missing for session ${sessionId}`,
            ),
          );
        }
        if (createOpts) {
          const hydrated = await hydrateActiveOrcaSessionIfNeeded(
            sess,
            createOpts as CreateOpts,
            requestedSendOpts.fromDeviceLinkClient === true,
          );
          if (hydrated?.kind === 'failure') return hydrated.result;
          if (hydrated) sess = hydrated.session;
        }
      }

      return dispatch(sess, message, requestedSendOpts, sessionId, createOpts, dispatchProductTurn, undefined, retryHandoff);
    },
  };

  async function dispatch(
    sess: MakerSendTransactionSession | undefined | null,
    message: unknown,
    requestedSendOpts: MakerSendOptions,
    sessionId: string,
    createOpts: unknown,
    dispatchProductTurn: (() => void) | undefined,
    recovery?: SharedReconnectRecovery,
    retryHandoff?: { full: string; forRetry: string },
    closingRetry = false,
  ): Promise<DesktopMakerSendResult> {
      recovery?.assertCurrent();
      if (!sess) {
        if (!createOpts)
          throwIpcError('NOT_FOUND', `Session ${sessionId} not found and no createOpts provided`);
        const co = deps.buildCreateOptsWithStderr({ ...(createOpts as CreateOpts), id: sessionId });
        await deps.reconcileCreateOptsWithDb?.(sessionId, co);
        const lazy = await lazyCreateSession(sessionId, co, recovery?.assertCurrent, recovery);
        if (lazy.kind === 'failure') {
          if (recovery) throw recovery.error;
          return lazy.result;
        }
        sess = lazy.session;
        recovery?.onReplacementSession(sess);
      }

      if (sess.isTurnRunning()) {
        throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
      }
      if (
        requestedSendOpts.ackInterruptedTurnOnDispatch !== undefined &&
        typeof requestedSendOpts.ackInterruptedTurnOnDispatch !== 'boolean'
      ) {
        throwIpcError('INVALID_PARAMS', 'ackInterruptedTurnOnDispatch must be a boolean');
      }
      let outgoingMessage = message;
      let outgoingSendOpts: unknown = requestedSendOpts;
      let cleanupAfterAcceptance: (() => void) | undefined;
      let cleanupBeforeAcceptance: (() => void | Promise<void>) | undefined;
      let cleanupLocalMaterialization: (() => void | Promise<void>) | undefined;
      // `Session.send()` may invoke onAccepted (and therefore persist the
      // durable user row) before a later abort/stop makes it return
      // `accepted:false`.  Keep local materialisation alive once that row
      // exists; otherwise the pre-accept cleanup would delete the only media
      // reference still used by the transcript.
      let userMessagePersisted = !!recovery;
      let providerDispatchStarted = false;
      let sendAccepted = false;
      let cancelCardReply: (() => void) | undefined;
      let cancelQuestionReply: (() => void) | undefined;
      if (deps.materializeDirectSendOssAttachments) {
        const materialized = await deps.materializeDirectSendOssAttachments(
          sessionId,
          outgoingMessage,
          outgoingSendOpts,
        );
        outgoingMessage = materialized.message;
        // A materializer that has no sendOpts rewrite may omit the field. Keep
        // the caller's persistence/dispatch options in that case; dropping
        // them would silently turn a durable user send into a non-persisted
        // direct vendor call.
        if (materialized.sendOpts !== undefined) outgoingSendOpts = materialized.sendOpts;
        cleanupAfterAcceptance = materialized.cleanupAfterAcceptance;
        cleanupBeforeAcceptance = materialized.cleanupBeforeAcceptance;
        cleanupLocalMaterialization = materialized.cleanupLocalMaterialization;
      }
      const cleanupRejectedMaterialization = async (): Promise<void> => {
        if (userMessagePersisted) {
          // The local file is now owned by the durable transcript row. The
          // remote OSS object is still ephemeral and can be released even if
          // the vendor later rejects or throws after onAccepted.
          try {
            cleanupAfterAcceptance?.();
          } catch (err) {
            deps.log.warn('send: direct OSS post-persist cleanup failed', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        if (!cleanupBeforeAcceptance) return;
        try {
          await cleanupBeforeAcceptance();
        } catch (err) {
          deps.log.warn('send: direct OSS materialization cleanup failed', {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      const cleanupAcceptedNonPersistedMaterialization = async (): Promise<void> => {
        // Without a durable transcript row, no later lifecycle callback owns the
        // local media refs. Accepted direct sends must release them here; a
        // persisted send intentionally keeps them for transcript replay.
        if (userMessagePersisted || !cleanupLocalMaterialization) return;
        try {
          await cleanupLocalMaterialization();
        } catch (err) {
          // Vendor dispatch is already irreversible; cleanup remains best effort.
          deps.log.warn('send: accepted direct OSS local cleanup failed', {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      let normalized: IpcUserMessage;
      try {
        const replay = acceptedAttachmentReplay(requestedSendOpts);
        normalized = replay
          ? await deps.prepareSendUserMessage(sessionId, outgoingMessage, replay)
          : await deps.prepareSendUserMessage(sessionId, outgoingMessage);
      } catch (err) {
        await cleanupRejectedMaterialization();
        throw err;
      }
      // session-agent-switch:切换后首条可附带上下文的消息注入交接。
      // 落库/显示内容(persistUserMessage.content)不含交接段——display 与 sent 分离。
      const workdirRecoveryNote = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
        ? deps.peekWorkingDirectoryRecoveryNote?.(sessionId, sess.workDir) ?? null
        : null;
      const withRecoveryNote = workdirRecoveryNote
        ? prependNoteToWireUserMessage(normalized as HandoffWireMessage, workdirRecoveryNote)
        : normalized;
      // Native commands must lead the provider input. Defer the handoff rather
      // than discarding it or consuming it when only the command is accepted.
      const fullPendingHandoff = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
        ? (await deps.peekPendingHandoff?.(sessionId, requestedSendOpts.persistUserMessage?.automaticReplaySourceClientId)) ?? null
        : null;
      const pendingHandoff = retryHandoff?.full && fullPendingHandoff?.endsWith(retryHandoff.full)
        ? fullPendingHandoff.slice(0, -retryHandoff.full.length) + retryHandoff.forRetry
        : fullPendingHandoff;
      const withHandoff = pendingHandoff
        ? prependHandoffToUserMessage(withRecoveryNote as HandoffWireMessage, pendingHandoff)
        : withRecoveryNote;
      // 计划对账:旧的未收口计划让 agent 顺手交代(更新/修订/清掉)。位置在交接段
      // 之前——两段各自带"以下是用户的新消息"式结束标记,对账在外层不破坏交接正文。
      // 只对"用户真的开口"的普通新轮次注入,判定用白名单而非枚举内部来源
      // (scheduler/auto-resume/compact/UI 触发续跑…漏一个就会让自动轮次去动
      // 一份用户没打算收的计划):
      //  - 排除一切带内部来源标记的派发(origin / autoResume);
      //  - 排除斜杠控制消息(/compact 等,以 '/' 开头的纯指令)与合成触发
      //    ([UI_ACTION_TRIGGER] 前缀,coordinator 的续跑指令);
      //  - 只在消息即将作为可显示 user 行落库(persistUserMessage.content 非空)
      //    时注入——内部控制轮次都不落可显示 user 行。
      // 失败静默跳过:对账是锦上添花,不能挡发送。
      const soForReconcile = (outgoingSendOpts ?? {}) as MakerSendOptions;
      // 落库内容是 stringifyUserContent 信封({"text":...}),裸 startsWith 只会
      // 看到 '{'——必须先抽出纯文本再分类,否则 /compact、[UI_ACTION_TRIGGER]
      // 一类控制消息全部漏网(review P2)。
      const reconcilePersistContent = soForReconcile.persistUserMessage?.content;
      const reconcilePersistText =
        reconcilePersistContent !== undefined
          ? extractPlainText(reconcilePersistContent).trim()
          : '';
      // 仅附件轮次(图片/文件,text 为空)同样是"用户真的开口":信封里带
      // images/files 即认可显示 user 行,不要求正文非空(review P2)。
      const reconcileHasAttachments = (() => {
        if (typeof reconcilePersistContent !== 'string') return false;
        if (!reconcilePersistContent.startsWith('{')) return false;
        try {
          const parsed = JSON.parse(reconcilePersistContent) as {
            images?: unknown;
            files?: unknown;
          };
          return (
            (Array.isArray(parsed.images) && parsed.images.length > 0) ||
            (Array.isArray(parsed.files) && parsed.files.length > 0)
          );
        } catch {
          return false;
        }
      })();
      // 斜杠开头不等于控制指令:`/tmp/build.log 为什么失败` 是普通提问,按首字符
      // 排除会让它绕过对账、遗留计划失去这一轮的收口机会(review P2)。信封里的
      // slashCommandRanges 是权威判据 —— Composer 对新消息总会写这个键(空数组
      // 表示"确认没有指令",见 stringifyUserContent 的注释),所以键在时只认
      // 起点为 0 的真实指令范围;键不在(旧数据 / 非 Composer 生产者)才退回
      // 首字符启发式。
      const reconcileSlashRanges = (() => {
        if (typeof reconcilePersistContent !== 'string') return undefined;
        if (!reconcilePersistContent.startsWith('{')) return undefined;
        try {
          const parsed = JSON.parse(reconcilePersistContent) as { slashCommandRanges?: unknown };
          return Array.isArray(parsed.slashCommandRanges) ? parsed.slashCommandRanges : undefined;
        } catch {
          return undefined;
        }
      })();
      const startsWithSlashCommand =
        reconcileSlashRanges !== undefined
          ? reconcileSlashRanges.some((range) => (range as { start?: unknown } | null)?.start === 0)
          : reconcilePersistText.startsWith('/');
      const isOrdinaryUserTurn =
        soForReconcile.origin === undefined &&
        soForReconcile.persistUserMessage?.autoResume !== true &&
        soForReconcile.persistUserMessage?.origin === undefined &&
        soForReconcile.persistUserMessage?.delivery !== 'steer' &&
        (reconcilePersistText.length > 0 || reconcileHasAttachments) &&
        !startsWithSlashCommand &&
        !reconcilePersistText.startsWith('[UI_ACTION_TRIGGER]');
      const planReconcile = isOrdinaryUserTurn
        ? ((await deps.peekPlanReconcileNote?.(sessionId).catch(() => null)) ?? null)
        : null;
      const withPlanReconcile = planReconcile
        ? prependNoteToWireUserMessage(withHandoff as HandoffWireMessage, planReconcile.note)
        : withHandoff;
      // 目标状态说明:用户的普通新轮次与自动任务轮次都要带上,模型才不会照着历史继续
      // 吐裁决块、承诺自动续跑。原生命令必须留在消息开头,同手机说明的占位规则。
      const goalInactiveNote =
        (isOrdinaryUserTurn || soForReconcile.origin?.kind === 'scheduler') &&
        shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
          ? ((await deps.peekGoalInactiveNote?.(sessionId).catch(() => null)) ?? null)
          : null;
      const withGoalInactiveNote = goalInactiveNote
        ? prependNoteToWireUserMessage(withPlanReconcile as HandoffWireMessage, goalInactiveNote)
        : withPlanReconcile;
      const so = (outgoingSendOpts ?? {}) as MakerSendOptions;
      // 消息来源说明(任务 / 伙伴 / 插件 / 共享任务成员):读落库 agentMeta 同一份主机
      // 盖章数据,只进 wire payload。排队 → 事务这条路只在这里加一次(coordinator 不加)。
      const messageSourceNote = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
        ? buildWireMessageSourceNote(
            {
              origin: soForReconcile.persistUserMessage?.origin,
              sourcePlugin: soForReconcile.persistUserMessage?.sourcePlugin,
              sharedTaskAuthor: soForReconcile.persistUserMessage?.sharedTaskAuthor,
              autoReviewUserText: soForReconcile.persistUserMessage?.[FORWARDED_REQUEST_RECEIPT],
            },
            {
              visibleText: reconcilePersistText,
              autoResume: soForReconcile.persistUserMessage?.autoResume === true,
              silentTurn: soForReconcile.persistUserMessage?.silentInput === true,
              sendToSession: sess.sendToSessionHint,
            },
          )
        : null;
      const replyQuoteNote = isOrdinaryUserTurn
        ? ((await deps.readReplyQuoteNote?.(sessionId, typeof reconcilePersistContent === 'string' ? reconcilePersistContent : undefined).catch(() => null)) ?? null)
        : null;
      const withReplyQuoteNote = replyQuoteNote
        ? await prependPrivateChatContext(withGoalInactiveNote as HandoffWireMessage, replyQuoteNote, sessionId, deps.prepareSendUserMessage)
        : withGoalInactiveNote;
      const withSourceNote = messageSourceNote
        ? prependNoteToWireUserMessage(withReplyQuoteNote as HandoffWireMessage, messageSourceNote)
        : withReplyQuoteNote;
      // 客户端说明(远程设备):同样只进 wire payload,落库/显示内容(persistUserMessage.content)
      // 不含它。位置在交接段**之前** —— 交接正文自带「以下是用户的新消息」结束标记,
      // 排在它后面会让说明插到那句话之后(顺序推导同 agentHandoff.composeForkOriginHandoff:
      // 元信息在前、交接正文在后、由交接自带的标记统一收尾)。
      // 设备来源只认主机盖章的 so.sourceDevice(排队项透传,或直连 IPC 边界按 async
      // context 盖章);没有设备信息时沿用旧的手机判据(直连走 deps 注入的 async context,
      // 排队走 so.fromMobileClient)。
      const sourceDevice = readWireSourceDevice(so.sourceDevice);
      const allowsEnvironmentNotes = shouldPrependMobileClientPromptNote(normalized, sess.agentKind);
      const mobileClientNote = allowsEnvironmentNotes
        ? buildClientEnvironmentNote({
            device: sourceDevice,
            host: sourceDevice ? deps.readHostDeviceIdentity?.() : undefined,
            legacyMobile: deps.isMobileClientInvoke?.() === true || so.fromMobileClient === true,
          })
        : null;
      // 个人版制作任务说明:与手机说明同层、同占位规则(原生命令必须留在消息开头)。
      const taskSource = await deps.readTaskSource?.(sessionId);
      const cindyMakeNote =
        taskSource === 'cindy-make' &&
        allowsEnvironmentNotes
          ? buildCindyMakeTaskNote()
          : null;
      const uiLanguage = allowsEnvironmentNotes
        ? turnUiLanguageFromSendOpts(so, deps.getResolvedMainLocale()) : null;
      const uiLanguageNote = allowsEnvironmentNotes && uiLanguage
        ? buildUiLanguageErrorNote(uiLanguage, {
            classicalStyle: turnClassicalStyleFromSendOpts(so, deps.getMainClassicalStyle()),
          })
        : null;
      // 这三段是"环境说明":同一原生上下文里内容没变就不重复发(wireNoteMemory)。交接首条
      // (原生上下文刚重建)整体重发;只有引擎接受后才记为已发送。斜杠命令轮次本来就不带
      // 说明,也不改写记忆——它不代表模型已经看过新的环境。
      const botThreadNote = allowsEnvironmentNotes
        ? ((await deps.readBotThreadNote?.(sessionId).catch(() => null)) ?? null)
        : null;
      const repeatableNotes: RepeatableWireNotes = {
        'side-chat': allowsEnvironmentNotes && taskSource === 'side-chat'
          ? SIDE_CHAT_CONTEXT : null,
        // Use both text and image identity to detect edits to a topic root.
        'bot-thread': botThreadNote ? JSON.stringify([botThreadNote.text, botThreadNote.imageUrls]) : null,
        'client-environment': mobileClientNote,
        'cindy-make': cindyMakeNote,
      };
      const wireNotePlan = allowsEnvironmentNotes
        ? (deps.planRepeatableWireNotes?.(sessionId, repeatableNotes, { force: pendingHandoff !== null }) ?? null)
        : null;
      const plannedNotes = wireNotePlan?.notes ?? repeatableNotes;
      const withMobileNote = plannedNotes['client-environment']
        ? prependNoteToWireUserMessage(withSourceNote as HandoffWireMessage, plannedNotes['client-environment'])
        : withSourceNote;
      const withCindyMakeNote = plannedNotes['cindy-make']
        ? prependNoteToWireUserMessage(withMobileNote as HandoffWireMessage, plannedNotes['cindy-make'])
        : withMobileNote;
      // Literary styles apply to this input only; do not deduplicate them across turns.
      let outgoing = uiLanguageNote
        ? prependNoteToWireUserMessage(withCindyMakeNote as HandoffWireMessage, uiLanguageNote)
        : withCindyMakeNote;
      if (plannedNotes['side-chat']) {
        outgoing = prependNoteToWireUserMessage(outgoing as HandoffWireMessage, plannedNotes['side-chat']);
      }
      if (plannedNotes['bot-thread'] && botThreadNote) {
        outgoing = await prependPrivateChatContext(outgoing as HandoffWireMessage, botThreadNote, sessionId, deps.prepareSendUserMessage);
      }
      // The note belongs to the message that closed the card. A native command (a slash input) keeps its
      // first characters, so it carries no note and the note is dropped rather than left for the next message.
      const pendingOwnerNote = deps.readInputHandoffOwnerNote?.(sessionId) ?? null;
      const inputHandoffOwnerNote = allowsEnvironmentNotes ? pendingOwnerNote : null;
      if (pendingOwnerNote && !allowsEnvironmentNotes) deps.inputHandoffOwnerNoteDelivered?.(sessionId);
      if (inputHandoffOwnerNote) {
        outgoing = prependNoteToWireUserMessage(outgoing as HandoffWireMessage, inputHandoffOwnerNote);
      }
      const appContext = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
        ? await deps.readMcpAppModelContext(sessionId)
        : undefined;
      if (appContext?.text) {
        outgoing = prependNoteToWireUserMessage(outgoing as HandoffWireMessage, appContext.text);
      }
      outgoing = attachSessionReferenceReadNoteToWireMessage(
        outgoing as HandoffWireMessage,
        {
          sessionReadHint: sess.sessionReadHint,
          disabled: so.toolsDisabled === true,
        },
      );
      let runtimeContext = recovery?.runtimeContext;
      if (allowsEnvironmentNotes) {
        try {
          const pending = !recovery ? deps.composeRuntimeContext?.(sessionId,
            () => runtimePluginInputText(so[AUTO_REVIEW_SOURCE_CONTENT] ?? so[MAIN_OWNED_SEND_CONTEXT]?.rawChannelText ?? message), so.signal) : undefined;
          if (pending) so.onRuntimePreparation?.();
          if (pending) runtimeContext = await pending;
          if (runtimeContext) outgoing = appendRuntimePluginContext(outgoing as HandoffWireMessage, runtimeContext);
        } catch (error) {
          await cleanupRejectedMaterialization();
          if (so.signal?.aborted) {
            return toCompatibleMakerSendResult(toDesktopSessionDispatchOutcome(
              { accepted: false, reason: 'cancelled-before-dispatch' },
              { source: 'maker-ipc', context: `SEND/${sessionId}/runtime-context` },
            ));
          }
          if (!(error instanceof RuntimePluginControlError)) throw error;
          const code = error.action === 'skip' ? 'PLUGIN_TURN_SKIPPED' : 'PLUGIN_TURN_BLOCKED';
          return toCompatibleMakerSendResult(createHostSendFailure(code, 'The selected runtime plugin stopped this reply.'));
        }
      }
      if (sess.agentKind === 'acp') {
        outgoing = defusePluginEngineWireEnvelope(
          outgoing as HandoffWireMessage,
          normalized as HandoffWireMessage,
          sess.getPluginEngineCommandNames?.(),
        );
      }
      const assertAppCurrent = so[MCP_APP_MESSAGE_GUARD] || appContext?.text
        ? async () => {
            await so[MCP_APP_MESSAGE_GUARD]?.();
            await appContext?.assertCurrent();
          }
        : undefined;
      const meta = await deps.getSessionMeta(sessionId).catch(() => null);
      let persistUserMessage = readPersistUserMessageOption(so);
      const startCardReply = so[FEISHU_CARD_REPLY] && persistUserMessage && typeof persistUserMessage.content === 'string'
        ? await (await import('../hook-control/taskCards.js')).prepareFeishuCardReply(sessionId, persistUserMessage.clientId, persistUserMessage.content, so[FEISHU_CARD_REPLY])
        : undefined;
      const additionalPersistRows = (requestedSendOpts[QUEUED_TURN_BATCH] ?? [])
        .flatMap(row => {
          const parsed = readPersistUserMessageOption({ persistUserMessage: row });
          return parsed ? [parsed] : [];
        });
      const persistedBatchRows = new Set<string>();
      const headBatchClientId = persistUserMessage?.clientId;
      const directDesktopContext = readDesktopQueueSendContext(persistUserMessage, so);
      const mainOwnedSendContext = so[MAIN_OWNED_SEND_CONTEXT] ?? directDesktopContext;
      // Capture before handoff, reconciliation and mobile notes. Identity-bearing channels
      // still use MAIN_OWNED_SEND_CONTEXT.rawChannelText in core; do not mint owner identity.
      const trustedUserText = typeof so[AUTO_REVIEW_SOURCE_CONTENT] === 'string'
        ? so[AUTO_REVIEW_SOURCE_CONTENT] as string
        : mainOwnedSendContext?.origin.kind === 'desktop' ? mainOwnedSendContext.rawChannelText : undefined;
      const autoReviewSourceContent = so[AUTO_REVIEW_SOURCE_CONTENT]
        ?? (typeof normalized === 'string' ? normalized : normalized.content) as UserMessage['content'];
      let restoredAutoReviewIntent = so[AUTO_REVIEW_USER_INTENT];
      // The coordinator's scheduled continuation is not a new user message. Restore
      // the owning task's authored requests at dispatch, including later revocations.
      // Never use the agent-authored schedule prompt as evidence of permission.
      const plannedModes = createOpts as Partial<CreateOpts> | undefined;
      const scheduledOrigin = so.origin?.kind === 'scheduler' && !isIndependentSchedulerOrigin(so.origin) ? so.origin : undefined;
      const expectedScheduledModes = scheduledOrigin ? routinePermissionSnapshot(undefined, {
        permissionMode: plannedModes?.permissionMode ?? sess.stablePermissionModeState?.mode,
        planModeEnabled: plannedModes?.planMode ?? sess.stablePlanModeState?.enabled,
      }) : null;
      let latestScheduledModes: { permissionMode: unknown; planModeEnabled: unknown } | null = null;
      const assertScheduledModes = () => {
        const current = routinePermissionSnapshot(sess, latestScheduledModes);
        if (!current || deps.getSession(sessionId) !== sess
          || current.permissionMode !== expectedScheduledModes?.permissionMode
          || current.planMode !== expectedScheduledModes?.planMode) {
          recovery?.onScheduledModesChanged();
          throwIpcError('PRECONDITION_FAILED', 'Scheduled task modes changed before vendor dispatch');
        }
      };
      const resolveScheduledIntent = scheduledOrigin ? async () => {
        // A queued teammate routine is reviewed against its own instruction, exactly as
        // when it dispatches directly; never against unrelated main-task chat.
        const routineIntent = teammateRoutineReviewIntent(scheduledOrigin.scheduleId, reconcilePersistText);
        let history: AutoReviewHistory = [];
        if (routineIntent === undefined) {
          try {
            history = await deps.readAutoReviewHistory?.(sessionId) ?? [];
          } catch {
            deps.log.warn('auto-review continuation history unavailable', { sessionId });
          }
        }
        latestScheduledModes = await deps.readScheduledPermissions?.(sessionId) ?? null;
        assertScheduledModes();
        return routineIntent ?? restoreAutoReviewUserIntent(history);
      } : undefined;
      if (resolveScheduledIntent) restoredAutoReviewIntent = undefined;
      if (!resolveScheduledIntent && restoredAutoReviewIntent === undefined && so[AUTO_REVIEW_DELEGATED_CONTINUATION]
        && (!mainOwnedSendContext || mainOwnedSendContext.origin.kind === 'desktop')) {
        const history = await deps.readAutoReviewHistory?.(sessionId) ?? [];
        restoredAutoReviewIntent = restoreAutoReviewUserIntent(history);
      }
      if (!resolveScheduledIntent && restoredAutoReviewIntent === undefined && isOrdinaryUserTurn && trustedUserText !== undefined
        && (!mainOwnedSendContext || mainOwnedSendContext.origin.kind === 'desktop')) {
        let history: AutoReviewHistory = [];
        try {
          history = await deps.readAutoReviewHistory?.(sessionId) ?? [];
        } catch {
          deps.log.warn('auto-review user history unavailable', { sessionId });
        }
        restoredAutoReviewIntent = restoreAutoReviewUserIntent(history, {
          clientId: persistUserMessage?.clientId ?? '',
          content: persistUserMessage?.content ?? { text: trustedUserText },
          authoredText: trustedUserText,
        });
      }
      const topLevelClearBoundary = normalizeExpectedClearBoundary(so.expectedClearBoundaryMs);
      const topLevelInputGeneration = normalizeExpectedInputGeneration(so.expectedInputGeneration);
      if (
        persistUserMessage &&
        ((persistUserMessage.expectedClearBoundaryMs === undefined &&
          topLevelClearBoundary !== undefined) ||
          (persistUserMessage.expectedInputGeneration === undefined &&
            topLevelInputGeneration !== undefined))
      ) {
        persistUserMessage = {
          ...persistUserMessage,
          ...(persistUserMessage.expectedClearBoundaryMs === undefined &&
          topLevelClearBoundary !== undefined
            ? { expectedClearBoundaryMs: topLevelClearBoundary }
            : {}),
          ...(persistUserMessage.expectedInputGeneration === undefined &&
          topLevelInputGeneration !== undefined
            ? { expectedInputGeneration: topLevelInputGeneration }
            : {}),
        };
      }
      const finalFenceOverrides: Record<string, unknown> = {};
      if (
        topLevelClearBoundary === undefined &&
        persistUserMessage?.expectedClearBoundaryMs !== undefined
      ) {
        finalFenceOverrides.expectedClearBoundaryMs = persistUserMessage.expectedClearBoundaryMs;
      }
      if (
        topLevelInputGeneration === undefined &&
        persistUserMessage?.expectedInputGeneration !== undefined
      ) {
        finalFenceOverrides.expectedInputGeneration = persistUserMessage.expectedInputGeneration;
      }
      const finalFenceSendOpts =
        Object.keys(finalFenceOverrides).length > 0 &&
        outgoingSendOpts &&
        typeof outgoingSendOpts === 'object'
          ? { ...(outgoingSendOpts as Record<string, unknown>), ...finalFenceOverrides }
          : Object.keys(finalFenceOverrides).length > 0
            ? finalFenceOverrides
            : outgoingSendOpts;
      let staleUserMessageRewound = false;
      const rewindPersistedUserMessageAfterClearIfStale = async (): Promise<void> => {
        const persistedUserMessage = persistUserMessage;
        const expectedClearBoundaryMs = persistedUserMessage?.expectedClearBoundaryMs;
        if (
          !persistedUserMessage ||
          !userMessagePersisted ||
          staleUserMessageRewound ||
          expectedClearBoundaryMs === undefined ||
          !deps.isClearBoundaryCurrent ||
          deps.isClearBoundaryCurrent(
            sessionId,
            expectedClearBoundaryMs,
            persistedUserMessage.expectedInputGeneration,
          )
        ) {
          return;
        }
        staleUserMessageRewound = true;
        try {
          for (const clientId of new Set([persistedUserMessage.clientId, ...persistedBatchRows])) {
            await deps.rewindPersistedUserMessageAfterClear?.(sessionId, clientId);
          }
        } catch (err) {
          // The send is already stale; cleanup remains best-effort and must not
          // turn a clear race into a duplicate retry prompt.
          deps.log.warn('send: stale user row rewind after clear failed', {
            sessionId,
            clientId: persistedUserMessage.clientId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      };
      const directPreDispatchHook = persistUserMessage ? null : deps.beforeDispatchDirectUserTurn;
      let directPreDispatchHookStarted = false;
      let userPromptPreviewSessionId: string | null = null;
      let userPromptPreviewClientId: string | null = null;
      const userPromptPreviewClientIds: string[] = [];
      const reconnectInput = requestedSendOpts.reconnectRecovery;
      const reconnect = !recovery && createOpts && persistUserMessage && reconnectInput
        && reconnectInput.canCapture?.(sess) !== false
        ? deps.captureSharedReconnectRecovery?.(sess) : undefined;
      const sendEvidence = recovery?.observeSend?.evidence
        ?? (reconnect && reconnectInput?.onUndispatchedFailure ? { handedToTransport: false } : undefined);
      const replacementEvidence: SharedReconnectSendEvidence = { handedToTransport: false };
      let replacementDispatched = false;
      let reconnectDisposed = false;
      const disposeReconnect = () => {
        if (reconnectDisposed) return;
        reconnectDisposed = true;
        reconnect?.dispose();
      };
      let completion: { result: DesktopMakerSendResult } | { error: unknown };
      let originalFailure: { error: unknown } | undefined;
      try {
        let cindyLearnInvocation: CindyLearnInvocationGrant | null = null;
        // Every Cindy harness consumes this exact-path pin at its provider
        // boundary: Codex sends a structured Skill item, Pi validates the live
        // command provenance, and Claude expands the attested file directly.
        if (persistUserMessage && deps.captureCindyLearnInvocation) {
          try {
            // Capture before Session.send: onAccepted persists this exact snapshot,
            // and the provider cannot start until that durable write completes.
            cindyLearnInvocation = await deps.captureCindyLearnInvocation(
              sess,
              persistUserMessage.content,
              extractIpcUserMessageText(normalized),
            );
          } catch (err) {
            // The message may still run as a normal Skill invocation, but the
            // privileged Learn host must fail closed without a dispatch snapshot.
            deps.log.warn('send: Learn Skill winner capture failed', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        // Capture on the executor immediately before vendor code. sess.send may
        // synchronously publish the continuation's new started marker before it
        // resolves, so the old-turn ack must use this strictly earlier value.
        const interruptedAckAt = Math.max(0, Date.now() - 1);
        const retryTranscriptUserEntryId = sess.agentKind === 'pi' && so.retryUserClientId
          ? await deps.readPiUserEntry?.(sessionId, so.retryUserClientId)
          : undefined;
        // Automatic cache replay replaces the native user entry without adding
        // another Cindy row. Keep later manual Retry attached to the active entry.
        const transcriptUserClientId = persistUserMessage?.clientId
          ?? (so[PI_CACHE_RECOVERY_EXPECTATION] ? so.retryUserClientId : undefined);
        const beforeProviderStart = deps.beforeProviderStart
          ? async () => {
              so.signal?.throwIfAborted();
              await assertAppCurrent?.();
              await deps.beforeProviderStart!(sessionId, finalFenceSendOpts);
              so.signal?.throwIfAborted();
              // The launcher's durable write can yield while an App is revoked.
              await assertAppCurrent?.();
            }
          : assertAppCurrent;
        // Cross-task mail uses the session binding; question answers carry their own scoped route.
        // Shared-task guest turns require owner-only confirmation on cindy_memory calls (Ask/Auto;
        // Full Access temporarily downgrades to Auto via withImTurnPermissions when supported,
        // and fails closed at the cindy_memory MCP boundary when per-turn confirmation cannot be enforced).
        const withInputPolicy = (dispatch: Parameters<typeof withImTurnPermissions>[1]) => {
          if (so.feishuGuestScope) {
            const imSession = getImMaker().getSession(sessionId);
            if (!imSession || imSession !== sess) throw new Error('CARD_SESSION_UNAVAILABLE');
            const policy = createFeishuGroupTurnPermissionPolicy(persistUserMessage?.clientId ?? sessionId, false, so.feishuGuestScope);
            return withImTurnPermissions({ session: imSession, policy }, dispatch);
          }
          if (persistUserMessage?.sharedTaskAuthor) {
            const tpCap = sess.capabilities?.turnPermissionPolicy;
            const currentMode = sess.stablePermissionModeState?.mode;
            const canDowngradeBypass = currentMode === 'bypassPermissions'
              && sess.capabilities?.setPermissionModeMidSession?.supported === true
              && sess.capabilities?.permissionModes?.some(m => m.id === 'auto') === true
              && !tpCap?.unsupportedPermissionModes?.includes('auto');
            const modeSupported = !currentMode
              || !tpCap?.unsupportedPermissionModes?.includes(currentMode)
              || canDowngradeBypass;
            if (
              tpCap?.supported?.supported === true
              && modeSupported
              && typeof (sess as Partial<Session>).onEvent === 'function'
            ) {
              return withImTurnPermissions(
                { session: sess as unknown as Session, policy: createSharedTaskGuestMemoryTurnPolicy() },
                dispatch,
              );
            }
            return withBlockedSharedGuestMemory(sess, dispatch);
          }
          return withTelegramQuestionPolicy(so[TELEGRAM_QUESTION_ORIGIN], sess, dispatch);
        };
        const send = () => withInputPolicy(questionOptions => sess.send(outgoing as never, {
          ...questionOptions,
          ...(retryTranscriptUserEntryId ? { retryTranscriptUserEntryId } : {}),
          ...(beforeProviderStart ? { beforeProviderStart } : {}),
          ...(assertAppCurrent || deps.assertQuotaContinuation
            ? {
                resolveAutoReviewUserIntent: async () => {
                  const intent = resolveScheduledIntent
                    ? await resolveScheduledIntent()
                    : restoredAutoReviewIntent ?? (so[MCP_APP_MESSAGE_GUARD]
                      ? restoreAutoReviewUserIntent([])
                      : undefined);
                  // Session awaits this existing authorization hook after all
                  // preparation (including vision), immediately before dispatch.
                  if (scheduledOrigin) await deps.assertScheduledDispatchRoute?.(sessionId);
                  await assertAppCurrent?.();
                  await deps.assertQuotaContinuation?.(sessionId, finalFenceSendOpts);
                  return intent;
                },
              }
            : resolveScheduledIntent ? { resolveAutoReviewUserIntent: async () => {
                const intent = await resolveScheduledIntent();
                await deps.assertScheduledDispatchRoute?.(sessionId);
                return intent;
              } } : {}),
          [AUTO_REVIEW_SOURCE_CONTENT]: autoReviewSourceContent,
          ...(so[AUTO_REVIEW_DELEGATED_CONTINUATION] ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } : {}),
          ...(so[INHERITED_CAPABILITY_SELECTION] !== undefined
            ? { [INHERITED_CAPABILITY_SELECTION]: so[INHERITED_CAPABILITY_SELECTION] }
            : {}),
          ...(cindyLearnInvocation
            ? {
                [PINNED_SKILL_INVOCATION]: {
                  name: 'learn',
                  path: cindyLearnInvocation.resolvedSkillPath,
                },
              }
            : {}),
          ...(restoredAutoReviewIntent !== undefined
            ? { [AUTO_REVIEW_USER_INTENT]: restoredAutoReviewIntent }
            : {}),
          logTitle: meta?.title,
          messageUuid: so.messageUuid,
          userName: so.userName,
          throwOnStartFailure: so.throwOnStartFailure,
          ...(so.toolsDisabled === true ? { toolsDisabled: true } : {}),
          turnAttemptToken: so.turnAttemptToken,
          signal: so.signal,
          [ASYNC_QUESTION_ANSWER]: so[ASYNC_QUESTION_ANSWER],
          [PI_CACHE_RECOVERY_EXPECTATION]: so[PI_CACHE_RECOVERY_EXPECTATION],
          ...(so[MODEL_REQUEST_CONTROL] ? { [MODEL_REQUEST_CONTROL]: so[MODEL_REQUEST_CONTROL] } : {}),
          onTurnReserved: channelTurnReservation(sess, so[HOST_WAKE_ROUTE] ?? channelTurnSourceFor(
            persistUserMessage?.origin,
            persistUserMessage?.botTaskCoordination !== undefined,
          ), so.onVendorTurnReserved),
          // scheduler 排队消息:origin 打到本轮 turnOrigin(IM 转播识别自动 turn),
          // 与 runner 直发路径的 session.send({ origin }) 语义对齐。
          origin: so.origin ?? so[TELEGRAM_QUESTION_ORIGIN],
          ...(mainOwnedSendContext
            ? { [MAIN_OWNED_SEND_CONTEXT]: mainOwnedSendContext }
            : {}),
          // 本条消息的计划意图快照(点击发送/入队瞬间的勾选,排队行透传)。对已
          // 存活会话是权威——排队期间用户改勾选不影响已排队行,反向也不误消耗
          // (语义见 maker-core SendOptions.planMode;undefined = 旧的消耗武装态)。
          ...(typeof (createOpts as { planMode?: unknown } | undefined)?.planMode === 'boolean'
            ? { planMode: (createOpts as { planMode: boolean }).planMode }
            : {}),
          ...(sess.agentKind === 'pi' &&
          transcriptUserClientId &&
          deps.linkPiUserEntry
            ? {
                onTranscriptUserEntry: async (piEntryId: string) => {
                  try {
                    const linked = await deps.linkPiUserEntry?.(
                      sessionId,
                      transcriptUserClientId,
                      piEntryId,
                    );
                    if (linked === false) {
                      deps.log.warn('send: Pi transcript entry target row missing', {
                        sessionId,
                        clientId: transcriptUserClientId,
                        piEntryId,
                      });
                    }
                  } catch (err) {
                    // provider 已接受 prompt；关联补丁失败只能降级为 legacy 恢复，不能
                    // 把发送结果翻成 rejected，避免 UI 重发同一条消息。
                    deps.log.warn('send: Pi transcript entry link failed (non-fatal)', {
                      sessionId,
                      clientId: transcriptUserClientId,
                      piEntryId,
                      err: err instanceof Error ? err.message : String(err),
                    });
                  }
                },
              }
            : {}),
          onAccepted: persistUserMessage
            ? async (signal) => {
              for (const row of [persistUserMessage, ...additionalPersistRows]) {
                const persistUserMessage = row;
                const rowAuthoredText = Object.hasOwn(row, AUTO_REVIEW_SOURCE_CONTENT)
                  ? row[AUTO_REVIEW_SOURCE_CONTENT] ?? readDesktopQueueSendContext(row, so)?.rawChannelText
                  : additionalPersistRows.length > 0
                    ? readDesktopQueueSendContext(row, so)?.rawChannelText
                    : trustedUserText;
                if (!recovery) persistUserMessage.onPersisting?.();
                if (!persistUserMessage.botTaskCoordination) {
                  deps.previewUserPrompt?.(sess, persistUserMessage.content, {
                    source: 'maker_send:onPersisting',
                    clientId: persistUserMessage.clientId,
                  });
                  userPromptPreviewSessionId = sessionId;
                  userPromptPreviewClientId = persistUserMessage.clientId;
                  userPromptPreviewClientIds.push(userPromptPreviewClientId);
                }
                try {
                  // The first attempt already persisted this input. Only the
                  // new runtime's dispatch preparation needs to run again.
                  if (!recovery) {
                    const dispatchRoute = deps.readDispatchRoute?.(
                      sess,
                      (persistUserMessage.origin ?? so.origin)?.kind === 'scheduler',
                    );
                    await deps.createDbMessage(
                    sessionId,
                    {
                      clientId: persistUserMessage.clientId,
                      role: 'user',
                      content: persistUserMessage.content,
                      agentMeta: {
                        ...(dispatchRoute ? { dispatchRoute } : {}),
                        ...(persistUserMessage.botTaskCoordination ? { botTaskCoordinationInput: persistUserMessage.botTaskCoordination } : {}),
                        ...(persistUserMessage.sharedTaskAuthor ? { sharedTaskAuthor: persistUserMessage.sharedTaskAuthor } : {}),
                        ...(persistUserMessage.silentInput ? { silentInput: true } : {}),
                        // 来源标签数据(只用于归属展示,不是权限判据)。
                        ...(sourceDevice ? { sourceDevice } : {}),
                        ...(persistUserMessage.sourcePlugin ? { sourcePlugin: persistUserMessage.sourcePlugin } : {}),
                        ...(additionalPersistRows.includes(row) ? {} : { uuid: so.messageUuid }),
                        ...(additionalPersistRows.length ? { queuedBatchHeadClientId: headBatchClientId } : {}),
                        ...(persistUserMessage[FORWARDED_REQUEST_RECEIPT]
                          ? { autoReviewUserText: persistUserMessage[FORWARDED_REQUEST_RECEIPT] }
                          : scheduledOrigin
                          ? { autoReviewUserText: { kind: 'scheduled-continuation' } }
                          : so[AUTO_REVIEW_DELEGATED_CONTINUATION]
                            ? { autoReviewUserText: { kind: 'delegated-continuation' } }
                          : rowAuthoredText !== undefined ? { autoReviewUserText: rowAuthoredText } : {}),
                        sdkSessionId: persistUserMessage.sdkSessionId,
                        ...(persistUserMessage.delivery
                          ? { delivery: persistUserMessage.delivery }
                          : {}),
                        // 自动补发的续跑指令:renderer 隐藏气泡 + 渲染「已重新连接」活动行,
                        // 同时也是 host 跳过额度充值的判据(见 register 的 createDbMessage)。
                        ...(persistUserMessage.autoResume ? { autoResume: true } : {}),
                        ...(persistUserMessage.autoResumeInfo
                          ? { autoResumeInfo: persistUserMessage.autoResumeInfo }
                          : {}),
                        ...(persistUserMessage.recoveryCheckpoint
                          ? { recoveryCheckpoint: persistUserMessage.recoveryCheckpoint }
                          : {}),
                        ...(persistUserMessage.agentFacingWireContent
                          ? { agentFacingWireContent: persistUserMessage.agentFacingWireContent }
                          : {}),
                        ...(cindyLearnInvocation && !additionalPersistRows.includes(row)
                          ? { cindyLearnInvocation }
                          : {}),
                        // 队列来源写入 agentMeta,不发给 maker-core。Orca 只在 persist
                        // 上;scheduler 直发可能只在 sendOpts.origin 上。
                        ...((persistUserMessage.origin ?? so.origin)
                          ? { origin: persistUserMessage.origin ?? so.origin }
                          : {}),
                      },
                    },
                    reconnect || persistUserMessage.shouldBroadcast ||
                      persistUserMessage.expectedClearBoundaryMs !== undefined
                      ? {
                          // This write supersedes earlier switch runs. Keep only the
                          // registration made by this send, using its local identity.
                          ...(reconnect ? { ownReconnectRecoverySignal: reconnect.signal } : {}),
                          ...(persistUserMessage.shouldBroadcast
                            ? { shouldBroadcast: persistUserMessage.shouldBroadcast }
                            : {}),
                          ...(persistUserMessage.expectedClearBoundaryMs !== undefined
                            ? {
                                expectedClearBoundaryMs: persistUserMessage.expectedClearBoundaryMs,
                              }
                            : {}),
                        }
                      : undefined,
                  );
                  }
                } catch (err) {
                  persistUserMessage.onPersistFailed?.();
                  throw err;
                }
                userMessagePersisted = true;
                persistedBatchRows.add(persistUserMessage.clientId);
                await rewindPersistedUserMessageAfterClearIfStale();
                // onPersisted 里可能挂着排队 orca 消息的 accepted 副作用(置 running /
                // autoBridgePending), 必须 await 完再放行 turn(同直发路径语义)。
                await persistUserMessage.onPersisted?.(signal);
              }
              }
            : directPreDispatchHook ? async (signal) => {
                await directPreDispatchHook(sessionId, signal);
                directPreDispatchHookStarted = true;
              } : undefined,
          onDispatching: () => {
            recovery?.assertCurrent();
            if (resolveScheduledIntent) assertScheduledModes();
            const original = so.directSessionRecovery;
            if (original && (original.permissionMode !== sess.stablePermissionModeState?.mode
              || original.planMode !== sess.stablePlanModeState?.enabled)) {
              throwIpcError('PRECONDITION_FAILED', 'Task permissions changed before direct session recovery');
            }
            if (persistUserMessage?.shouldBroadcast && !persistUserMessage.shouldBroadcast()) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded',
              );
            }
            deps.assertBeforeVendorDispatch?.(sessionId, finalFenceSendOpts, !!scheduledOrigin);
            const batchAttempt = requestedSendOpts[QUEUED_TURN_BATCH_ATTEMPT];
            if (batchAttempt) batchAttempt.handedToVendor = true;
            recovery?.onDispatching();
            if (persistUserMessage?.clientId) {
              deps.onModelDispatched?.(sessionId, persistUserMessage.clientId);
              for (const row of additionalPersistRows) deps.onModelDispatched?.(sessionId, row.clientId);
            }
            if (startCardReply) cancelCardReply = startCardReply(sess);
            cancelQuestionReply = activateTelegramQuestionReply(so[TELEGRAM_QUESTION_ORIGIN], sess, persistUserMessage?.clientId) || undefined;
            dispatchProductTurn?.();
            const desktopUser = mainOwnedSendContext?.origin.kind === 'desktop' ||
              (!!persistUserMessage?.clientId && !so.origin && !so.fromMobileClient);
            if (!persistUserMessage?.autoResume && desktopUser) deps.onUserProviderDispatch?.(sess.id);
            if (sess.agentKind === 'pi' && so.origin?.kind !== 'scheduler' && !persistUserMessage?.autoResume &&
                (mainOwnedSendContext ? ['desktop', 'im'].includes(mainOwnedSendContext.origin.kind) : !!persistUserMessage?.clientId)) {
              deps.onManualPiDispatch?.(sess.id);
            }
            if (userPromptPreviewSessionId) {
              for (const clientId of userPromptPreviewClientIds) deps.dispatchUserPromptPreview?.(userPromptPreviewSessionId, clientId);
            }
            providerDispatchStarted = true;
          },
        }));
        const sendResult = await (recovery?.observeSend ? recovery.observeSend.run(send)
          : reconnect ? reconnect.captureOffer(send, sendEvidence) : send());
        if (sendEvidence?.failure?.kind === 'unconfirmed') throw sendEvidence.failure.error;
        if (sendResult.accepted) recovery?.onDispatched?.();
        if (inputHandoffOwnerNote && sendResult.accepted) deps.inputHandoffOwnerNoteDelivered?.(sessionId);
        sendAccepted = sendResult.accepted;
        const batchAttempt = requestedSendOpts[QUEUED_TURN_BATCH_ATTEMPT];
        if (batchAttempt && sendAccepted) batchAttempt.accepted = true;
        if (sendAccepted) {
          appContext?.consume();
          cleanupAfterAcceptance?.();
          await cleanupAcceptedNonPersistedMaterialization();
        } else {
          await rewindPersistedUserMessageAfterClearIfStale();
          await cleanupRejectedMaterialization();
        }
        // Ordinary input (queued, direct, or remote) also replaces the previous
        // interruption. onAccepted alone is insufficient: dispatch can still be
        // cancelled before the vendor actually starts.
        if (sendResult.accepted) {
          try {
            await deps.ackInterruptedTurnDispatched?.(sessionId, interruptedAckAt);
          } catch (err) {
            // Dispatch is irreversible; marker persistence remains best-effort
            // and cannot turn an accepted send into a renderer-visible failure.
            deps.log.warn('send: interrupted-turn dispatch ack failed', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (fullPendingHandoff && sendResult.accepted) {
          // 只有跨过不可逆 dispatch 边界才消费;未派发保留 pending 下次重试。
          deps.consumePendingHandoff?.(sessionId);
        }
        // 环境说明同样只在引擎接受后记为已发送;被拒 / 抛错时下次照常重发。
        if (sendResult.accepted) wireNotePlan?.commit();
        if (workdirRecoveryNote && sendResult.accepted) {
          deps.consumeWorkingDirectoryRecoveryNote?.(sessionId, workdirRecoveryNote);
        }
        if (planReconcile?.sealedTurnId && sendResult.accepted) {
          try {
            await deps.consumeSealedPlanReconcileNote?.(sessionId, planReconcile.sealedTurnId);
          } catch (err) {
            deps.log.warn('send: completed plan guard consume failed', {
              sessionId,
              turnId: planReconcile.sealedTurnId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (userPromptPreviewSessionId && userPromptPreviewClientId) {
          if (sendResult.accepted) {
            for (const clientId of userPromptPreviewClientIds) deps.commitUserPromptPreview?.(userPromptPreviewSessionId, clientId);
          } else {
            for (const clientId of userPromptPreviewClientIds) deps.rollbackUserPromptPreview?.(
              userPromptPreviewSessionId,
              clientId,
              'maker_send:not-dispatched',
            );
          }
        }
        if (directPreDispatchHookStarted && !sendResult.accepted) {
          deps.onUndispatchedDirectUserTurn?.(sessionId);
        }
        completion = { result: toCompatibleMakerSendResult(
          toDesktopSessionDispatchOutcome(sendResult, {
            source: 'maker-ipc',
            context: `SEND/${sessionId}/send`,
          }),
        ) };
      } catch (error) {
        const err = sendEvidence?.failure?.kind === 'unconfirmed' ? sendEvidence.failure.error : error;
        const latestSession = deps.getSession(sessionId);
        const canRebuildClosedSession =
          !recovery &&
          !closingRetry &&
          Boolean(createOpts) &&
          !userMessagePersisted &&
          !providerDispatchStarted &&
          !sendEvidence?.handedToTransport &&
          sendEvidence?.failure?.kind !== 'unconfirmed' &&
          !sendAccepted &&
          !requestedSendOpts.signal?.aborted &&
          isSessionUnavailableError(err) &&
          (!latestSession ||
            latestSession !== sess ||
            isClosingOrClosedSession(latestSession) ||
            latestSession.getStatus?.() === 'error');
        if (canRebuildClosedSession) {
          deps.log.info('send: active session began closing before dispatch; rebuilding once', { sessionId });
          if (userPromptPreviewSessionId && userPromptPreviewClientId) {
            for (const clientId of userPromptPreviewClientIds) deps.rollbackUserPromptPreview?.(
              userPromptPreviewSessionId,
              clientId,
              'maker_send:failed-before-dispatch',
            );
          }
          if (directPreDispatchHookStarted) {
            deps.onUndispatchedDirectUserTurn?.(sessionId);
          }
          disposeReconnect();
          const rebuilt = await rebuildClosingOrErrorSession(
            sessionId,
            createOpts,
            requestedSendOpts.signal,
            'closing-retry',
            async () => {
              await rewindPersistedUserMessageAfterClearIfStale();
              await cleanupRejectedMaterialization();
            },
          );
          if (rebuilt.kind === 'failure') return rebuilt.result;
          return dispatch(
            rebuilt.session,
            message,
            requestedSendOpts,
            sessionId,
            createOpts,
            dispatchProductTurn,
            undefined,
            retryHandoff,
            true,
          );
        }
        if (!sendAccepted) {
          await rewindPersistedUserMessageAfterClearIfStale();
          await cleanupRejectedMaterialization();
        }
        if (userPromptPreviewSessionId && userPromptPreviewClientId) {
          for (const clientId of userPromptPreviewClientIds) deps.rollbackUserPromptPreview?.(
            userPromptPreviewSessionId,
            clientId,
            'maker_send:failed-before-dispatch',
          );
        }
        if (directPreDispatchHookStarted) {
          deps.onUndispatchedDirectUserTurn?.(sessionId);
        }
        completion = { error: err };
        if (reconnect && reconnectInput && sess.agentDeviceId && !sendAccepted && userMessagePersisted && persistUserMessage) {
          originalFailure = { error: err };
          const shareDeviceId = sess.agentDeviceId;
          const schedulerRunSignal = reconnectInput.schedulerRunSignal;
          const attempt = async () => {
            const offer = sendEvidence?.handedToTransport ? undefined : reconnect.takeOffer(err);
            if (!offer) {
              deps.log.warn('send: remote agent switch credential abandoned', {
                sessionId, reason: 'no-credential',
              });
              throw err;
            }
            // The stopped open and its offer prove nothing was sent. If a new
            // input already took over, retire this input without blocking it.
            const cancelledBeforeDispatch = () => toCompatibleMakerSendResult(toDesktopSessionDispatchOutcome(
              { accepted: false, reason: 'cancelled-before-dispatch' },
              { source: 'maker-ipc', context: `SEND/${sessionId}/shared-reconnect` },
            ));
            const abandoned = reconnectInput.signal.aborted || schedulerRunSignal?.aborted ? 'input-cancelled'
              : requestedSendOpts.signal?.aborted ? 'stop'
                : !reconnectInput.isCurrent() ? 'new-input'
                  : !reconnect.isCurrent() ? 'share-unavailable' : null;
            if (abandoned) {
              deps.log.warn('send: remote agent switch credential abandoned', { sessionId, reason: abandoned });
              if (schedulerRunSignal?.aborted) return cancelledBeforeDispatch();
              reconnectInput.signal.throwIfAborted();
              throw err;
            }
            const assertCurrent = () => {
              requestedSendOpts.signal?.throwIfAborted();
              schedulerRunSignal?.throwIfAborted();
              if (!reconnectInput.isCurrent() || !reconnect.isCurrent()) throw err;
            };
            const runId = so.origin?.kind === 'scheduler' ? so.origin.runId : undefined;
            let replacementSettled = false;
            let scheduledModesChanged = false;
            let replacementDispatching = false;
            let replacement: MakerSendTransactionSession | undefined;
            let stopped: true | undefined;
            let failure = err;
            deps.onSharedReconnectClaimed?.(sessionId, persistUserMessage.clientId);
            try {
              requestedSendOpts.onUndispatchedRetry?.();
              const closed = await reconnect.close().catch((error: unknown) => {
                deps.log.warn('send: remote agent switch credential abandoned', { sessionId, reason: 'close-failed' });
                throw error;
              });
              if (closed) {
                assertCurrent();
                const replacementOpts = schedulerRunSignal ? {
                  ...so,
                  signal: so.signal ? AbortSignal.any([so.signal, schedulerRunSignal]) : schedulerRunSignal,
                } : so;
                const replacementResult = await dispatch(undefined, outgoingMessage, replacementOpts, sessionId, createOpts, dispatchProductTurn,
                  {
                    error: err, clientId: persistUserMessage.clientId, shareDeviceId,
                    signal: AbortSignal.any([
                      reconnectInput.signal, reconnect.signal,
                      ...(schedulerRunSignal ? [schedulerRunSignal] : []),
                      ...(requestedSendOpts.signal ? [requestedSendOpts.signal] : []),
                    ]),
                    runtimeContext, offer, assertCurrent,
                    onReplacementSession: session => { replacement = session; },
                    // The accepted callback's rollback defers a run whose modes changed.
                    onScheduledModesChanged: () => { scheduledModesChanged = true; },
                    onDispatching: () => { replacementDispatching = true; },
                    onDispatched: () => { replacementDispatched = true; },
                    ...(sendEvidence ? { observeSend: {
                      evidence: replacementEvidence,
                      run: send => reconnect.captureOffer(send, replacementEvidence, true),
                    } } : {}),
                    expectedClearBoundaryMs: persistUserMessage.expectedClearBoundaryMs,
                  });
                // Keep the queue's existing Stop rollback result when the Session
                // explicitly reports cancellation before dispatch.
                // A dead replacement may report cancelled-before-dispatch even
                // without a Stop. It still owes the scheduler its original error.
                const status = replacement?.getStatus?.();
                const replacementLive = replacement != null && !replacement.hasStartedClosing?.()
                  && status !== 'closed' && status !== 'error';
                if (replacementResult.accepted) {
                  replacementSettled = replacementLive && deps.getSession(sessionId) === replacement;
                  if (!replacementSettled) {
                    failure = new Error('Replacement session ended after dispatch without a terminal result');
                  }
                } else if (replacementResult.reason === 'cancelled-before-dispatch' && reconnectInput.wasStopped?.()) {
                  stopped = true;
                }
                return replacementResult;
              }
              deps.log.warn('send: remote agent switch credential abandoned', { sessionId, reason: 'close-not-closed' });
              if (runId && (reconnectInput.wasStopped?.() || schedulerRunSignal?.aborted)) throw err;
            } catch (error) {
              if (error instanceof TurnDispatchUnconfirmedError) {
                failure = error;
                throw error;
              }
              if (runId && !replacementDispatching) {
                if (schedulerRunSignal?.aborted) return cancelledBeforeDispatch();
                if (reconnectInput.wasStopped?.()) {
                  stopped = true;
                  return cancelledBeforeDispatch();
                }
              }
              if (error instanceof SnapshotOperationDeadlineError) failure = error;
              // A newer manual input can take over while the replacement is
              // opening. Keep that cancellation distinct from a quota error.
              reconnectInput.signal.throwIfAborted();
              throw error;
            } finally {
              // A cancelled FireContext already settles its own run.
              if (runId && !schedulerRunSignal?.aborted && !replacementSettled && (stopped || !scheduledModesChanged)) {
                deps.onSharedReconnectFailed?.(sessionId, runId, failure, stopped);
              }
              deps.onSharedReconnectFinished?.(sessionId, persistUserMessage.clientId);
            }
            return undefined;
          };
          const outcome = await attempt().then(
            result => ({ ok: true as const, result }),
            error => ({ ok: false as const, error }),
          );
          if (!outcome.ok) completion = { error: outcome.error };
          else if (outcome.result !== undefined) completion = { result: outcome.result };
          else if (deps.isSessionRunningError(err)) {
            throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
          }
        } else if (deps.isSessionRunningError(err)) {
          throwIpcError('SESSION_RUNNING', `Session ${sessionId} is already running a turn`);
        }
      } finally {
        if (!sendAccepted) {
          try { cancelCardReply?.(); } finally { cancelQuestionReply?.(); }
        }
        disposeReconnect();
      }

      // Both Session's non-accepted return and a thrown failure settle here.
      // Each attempt must independently prove the input did not reach the agent.
      if (reconnect && reconnectInput?.onUndispatchedFailure && sendEvidence && userMessagePersisted
        && !sendAccepted && !replacementDispatched && !('result' in completion && completion.result.accepted)
        && !reconnectInput.signal.aborted && !requestedSendOpts.signal?.aborted
        && !reconnectInput.schedulerRunSignal?.aborted && !reconnectInput.wasStopped?.() && reconnectInput.isCurrent()
        && [sendEvidence, replacementEvidence].every(evidence => !evidence.handedToTransport
          || evidence.failure?.kind === 'not-written' || evidence.failure?.kind === 'rejected')) {
        reconnectInput.onUndispatchedFailure();
        if (originalFailure) throw originalFailure.error;
        if (sendEvidence.failure) throw sendEvidence.failure.error;
        if ('result' in completion && !completion.result.accepted) throw new Error(completion.result.outcome.message);
      }
      if ('error' in completion) throw completion.error;
      return completion.result;
  }
}
