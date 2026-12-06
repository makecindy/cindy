import type { AgentKind, EngineKind } from '@cindy/maker-core';
import { normalizeOrcaWorkerLabel, normalizeOrcaWorkerRole } from '@cindy/maker-shared/orca-team';
import { ORCA_AUTO_BRIDGE_FAILURE_MARKER } from '@cindy/maker-shared/message-sender';

import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { OrcaStructuredWorkerReport } from '@cindy/orca-workflow';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import type {
  CollabDispatchFailureOutcome,
  CollabDispatchQueuedOutcome,
  CollabDispatchSuccessOutcome,
} from './collabSendOutcome.js';
import { AcceptedCallbackDispatchCancelled } from './acceptedCallbackRunner.js';
import {
  dropLeadDispatchFact,
  forgetLeadDispatchLedger,
  noteLeadDispatchFact,
  sessionInstanceToken,
} from './orcaDispatchClaims.js';
import { rebuildQueuedOrcaLeadMessage } from './orcaInterAgentDispatcher.js';
import { isOrcaCollaborationMessage } from './orcaQueueNote.js';
import {
  createSessionQueueControlService,
  type UnsupportedQueueSnapshot,
  type QueuedSteerFallbackReason,
  type QueuedSteerOutcome,
  type SessionQueueHoldGate,
} from './sessionQueueControl.js';
import type { OrcaSteerFallbackReason } from './orcaInterAgentDispatcher.js';
import type { RemoteWorkerReportContext } from './orcaRemoteWorkerRuntime.js';

/**
 * OrcaTeamService 只接管已存在 worker 的派活、释放、归档与 auto-bridge。
 * 普通 worker 创建由 OrcaWorkerCreationService 处理；开启协同的 team 生命周期编排由 OrcaLifecycleService 处理。
 * 契约锚点：accepted/rollback 与 terminal auto-bridge 不变量见 docs/dev-rules/orca-team-architecture.md「协同运行时行为契约」。
 */
export type OrcaWorkerStatus = 'idle' | 'running' | 'done' | 'error';
export type OrcaWorkerEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/** 从 store 读出的 worker 快照；service 不持有 Drizzle row，方便测试和 provider 复用。 */
export interface OrcaWorkerRecordSnapshot {
  id: string;
  teamId: string;
  leadSessionId: string;
  sessionId: string;
  status: OrcaWorkerStatus;
  label: string | null;
  role: string;
  focused: boolean;
  idleSince: string | null;
  /** 最新一份结构化回报；缺省/ null = 旧自由文本路径（行为不变）。 */
  latestReport?: OrcaStructuredWorkerReport | null;
  session: {
    title: string;
    agentKind: EngineKind;
    model: string;
    effort: string | null;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
  };
}

/** worker 与 lead 的最小链接信息，足够完成 resume、broadcast 和 auto-bridge。 */
export interface OrcaWorkerLinkSnapshot {
  workerId: string;
  teamId: string;
  workerSessionId: string;
  leadSessionId: string;
}

/** send_to_worker 对外允许暴露的错误码，内部 host-send code 必须在 service 边界归一。 */
export type SendToWorkerFailureCode =
  'NOT_FOUND' | 'ARCHIVED' | 'DELETED' | 'BUSY' | 'AGENT_NOT_READY' | 'INVALID_ARGS' | 'INTERNAL' | 'DELIVERY_UNKNOWN';

/** provider / IPC 共享的 send_to_worker 结果；worker 派活不允许创建新 session。 */
export type SendToWorkerResult =
  | {
      ok: true;
      agentKind: EngineKind;
      wakeKind: 'resumed' | 'already-active' | 'queued' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      /** wakeKind='queued' 时回传:排队消息的可寻址句柄,供 lead 后续查看/修改/撤回。 */
      queuedMessageId?: string;
      /** 请求插话却进了队列时的原因。 */
      steerFallbackReason?: OrcaSteerFallbackReason;
      /** 目标队列里有用户停点:消息只是入队,不会被自动执行。 */
      queueHeld?: boolean;
      /** 这次派发取代的、Lead 还没读到的该 Worker 异常终止回报；已从 Lead 队列撤下。 */
      supersededFailureNotices?: WithdrawnFailureNotice[];
    }
  | {
      ok: false;
      errorCode: SendToWorkerFailureCode;
      message: string;
    };

export type WorkerInterruptStopOutcome =
  'requested' | 'waiting-for-safe-point' | 'no-active-turn' | 'unconfirmed' | 'unsupported';

export type InterruptWorkerResult =
  | {
      ok: true;
      agentKind: EngineKind;
      queuedMessageId: string;
      stopOutcome: WorkerInterruptStopOutcome;
      queuePaused: boolean;
      /** 同 SendToWorkerResult.supersededFailureNotices。 */
      supersededFailureNotices?: WithdrawnFailureNotice[];
    }
  | { ok: false; errorCode: SendToWorkerFailureCode; message: string };

/** 底层派发只暴露 dispatch/queue 结果；service 根据派发前 live 状态映射 wakeKind。 */
export type DispatchWorkerMessageResult =
  | {
      ok: true;
      mode: 'dispatched' | 'queued' | 'steered';
      /** Accepting runtime locally; remote delivery reports the execution device's Agent at enqueue. */
      agentKind?: EngineKind;
      /** 底层 dispatcher 为该消息生成的 clientId;queued 模式下即队列内寻址句柄。 */
      clientId: string;
      dispatchOutcome: CollabDispatchSuccessOutcome | CollabDispatchQueuedOutcome;
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      steerFallbackReason?: OrcaSteerFallbackReason;
    }
  | {
      ok: false;
      dispatchOutcome: CollabDispatchFailureOutcome;
    };

/** service 内部 worker 派活请求，dispatchMeta 用于保留 MCP/IPC 调用来源和诊断上下文。 */
export interface DispatchWorkerTaskParams {
  targetSessionId: string;
  message: string;
  /** 可选, 随首条任务发给 worker 的本机图片绝对路径; 仅本机 worker。 */
  imagePaths?: string[];
  /** The host's own continuation after the app exited: delivered as the hidden instruction, not a Lead message. */
  hostContinuation?: (item: AgentInputQueuedMessage) => boolean;
  dispatchMeta: {
    source: string;
    context: string;
  };
}

/** worker 派活的 domain 结果，保留 queued 与 dispatchOutcome 供不同 adapter 自行翻译。 */
export type DispatchWorkerTaskResult =
  | {
      dispatched: true;
      queued?: false;
      dispatchOutcome: CollabDispatchSuccessOutcome;
      agentKind: EngineKind;
      wakeKind: 'resumed' | 'already-active' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
    }
  | {
      dispatched: false;
      queued: true;
      dispatchOutcome: CollabDispatchQueuedOutcome;
      agentKind: EngineKind;
      wakeKind: 'queued';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      /** 排队消息的可寻址句柄(coordinator 队列内的 clientId)。 */
      queuedMessageId: string;
      steerFallbackReason?: OrcaSteerFallbackReason;
      /** 目标队列有用户停点:本条只是入队,不会被自动执行。 */
      queueHeld?: boolean;
    }
  | {
      dispatched: false;
      queued?: false;
      dispatchOutcome: CollabDispatchFailureOutcome;
    };

/** 简单生命周期操作的 domain result，供 IPC 与 MCP adapter 各自翻译。 */
export type OrcaOkResult =
  | { ok: true; workerId?: string; /** 归档时一并撤下的、Lead 还没读到的异常终止回报条数。 */ withdrawnFailureNotices?: number }
  | { ok: false; errorCode: string; message: string };

/**
 * Worker 异常终止自动回报的固定开头；撤下过期回报时按它识别，桌面与手机界面也按同一常量
 * 把这类回报标成异常终止（maker-shared messageSender）。
 */
export const ORCA_AUTO_BRIDGE_FAILURE_HEADER = ORCA_AUTO_BRIDGE_FAILURE_MARKER;

/**
 * 自动回传只有一种开头。自动回传按定义不带状态：Worker 真交了结构化回报，
 * 那份报告由 send_to_lead 直接送达 Lead，这一轮不会再走回传。宿主不拿代理
 * 信息之类旁证去推断状态。
 */
export const ORCA_AUTO_BRIDGE_NO_STATE_HEADER = '[Auto-bridged: 回合结束，未带状态]';

/** 回执里带回的异常终止回报正文上限；完整内容仍在 Worker 自己的任务里。 */
const MAX_WITHDRAWN_FAILURE_NOTICE_TEXT = 1200;

/** Lead 队列里一条因 Lead 已对该 Worker 采取行动而撤下的异常终止回报。 */
export interface WithdrawnFailureNotice {
  queuedMessageId: string;
  text: string;
}

/**
 * 附在异常终止回报末尾的宿主说明：Worker 出错后原样保留，可以原地继续或先换模型。
 * 2026-11-10 现场：五个 Worker 撞上用量上限后被全部归档重建，丢了上下文，还撞上名字冲突。
 */
export function buildWorkerFailureRecoveryNote(workerSessionId: string): string {
  return (
    '(Host note: this Worker is kept as it is: its conversation, working directory and uncommitted changes ' +
    `are intact, and its status is now error. To retry or continue, send_to_worker to the same worker (session_id: ${workerSessionId}). ` +
    'For a usage limit, keep the selected model and let its provider group try another account. Once those accounts are exhausted, continue this Worker using its configured model fallback order. Report the limit if no configured candidate can continue. ' +
    'For a requested route change use set_worker_runtime (models and sources from list_available_models; local Workers only), ' +
    'then send_to_worker: the new route starts with this conversation. ' +
    'Archiving it and creating a replacement starts over without this context.)'
  );
}

const SUBSCRIPTION_ROUTE_FAILURE = /\[(SUBSCRIPTION_ACCOUNT_(?:LIMITED|UNAVAILABLE|LOGIN_REQUIRED|SIGNING_IN))\]/;

/**
 * send_to_worker could not start the Worker on its current subscription route. The Lead
 * cannot see account quotas the way the picker shows them, so say what failed and what
 * continues the same Worker. Everything else keeps the host message as it was.
 */
export function workerRouteFailureHint(message: string): string | null {
  const code = SUBSCRIPTION_ROUTE_FAILURE.exec(message)?.[1];
  if (!code) return null;
  const resetAtMs = Number(/resetAtMs=(\d+)/.exec(message)?.[1]);
  const reason = code === 'SUBSCRIPTION_ACCOUNT_LIMITED'
    ? `its subscription account is at its usage limit${Number.isFinite(resetAtMs) && resetAtMs > 0 ? ` until ${new Date(resetAtMs).toISOString()}` : ''}`
    : code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' || code === 'SUBSCRIPTION_ACCOUNT_SIGNING_IN'
      ? 'its subscription account needs the user to sign in again'
      : 'its subscription account is unavailable';
  return (
    `The message was not delivered: the Worker's current route cannot start because ${reason}. ` +
    'Its conversation, working directory and changes are kept. Keep the selected model when changing accounts. After those accounts are exhausted, follow the configured model fallback order. To choose another source use ' +
    'set_worker_runtime (list_available_models lists models and sources; the same subscription source can move ' +
    'it to another of its accounts that has quota), then send_to_worker again; or wait and send then.'
  );
}

/** update_worker 的 domain result：worker 展示角色名与 team 内唯一 label。 */
export type UpdateWorkerResult =
  | { ok: true; workerId: string; role: string; label: string | null }
  | {
      ok: false;
      errorCode:
        | 'WORKER_NOT_FOUND'
        | 'INVALID_PARAMS'
        | 'DUPLICATE_LABEL'
        | 'WORKER_STATE_CHANGED'
        | 'INTERNAL';
      message: string;
    };

/** worker 排队消息控制(list/update/cancel)对外暴露的失败码。 */
export type WorkerQueuedMessageFailureCode =
  | 'UNSUPPORTED_CAPABILITY'
  | 'WORKER_NOT_FOUND'
  | 'QUEUED_MESSAGE_NOT_FOUND'
  | 'NOT_LEAD_MESSAGE'
  | 'NOT_ORCA_MESSAGE'
  | 'MESSAGE_CONSUMING'
  | 'MESSAGE_HELD'
  | 'QUEUE_HELD_BOUNDARY'
  | 'QUEUE_HAS_HELD'
  | 'QUEUE_CHANGED'
  | 'INVALID_ARGS'
  | 'INTERNAL';

/**
 * worker 队列里单条排队消息的 lead 可见投影。口径是「看得全、只能动自己的」
 * (2026-07-21 产品决策):三种来源的条目都回传正文(lead 条目取
 * origin.displayText 原始正文,用户手打 / scheduler 条目取排队正文),让 lead
 * 能基于完整队列内容做编排决策;但修改 / 撤回仍只对 lead 自己的 orca 条目开放。
 */
export interface WorkerQueuedMessageSnapshot {
  queuedMessageId: string;
  position: number;
  /** worker = Lead 自己队列里的 Worker 回报;lead = worker 队列里 Lead 发的消息。 */
  source: 'lead' | 'worker' | 'user' | 'scheduler';
  content: string;
  /** true = 该条正在 steering 投递中,不可修改 / 撤回。 */
  consuming: boolean;
  /** true = 用户把这一条设为队列停点:它及其之后的条目不会自动执行。 */
  held: boolean;
}

/** 排队消息控制的 domain result。 */
export type WorkerQueuedMessageControlResult =
  | { ok: true; workerId: string; queuedMessageId: string }
  | { ok: false; errorCode: WorkerQueuedMessageFailureCode; message: string };

type WorkerQueuedMessageFailure = { ok: false; errorCode: WorkerQueuedMessageFailureCode; message: string };

/** workerId=null 表示操作的是 Lead 自己的输入队列。 */
export type SteerWorkerQueuedMessageResult =
  | {
      ok: true;
      workerId: string | null;
      queuedMessageId: string;
      delivery: 'steered' | 'queued';
      reason?: QueuedSteerFallbackReason;
    }
  | WorkerQueuedMessageFailure;

export type MoveWorkerQueuedMessageResult =
  | { ok: true; workerId: string | null; queuedMessageId: string; position: number }
  | WorkerQueuedMessageFailure;

/** 把队列停点挂到一条排队消息上;workerId=null 表示 Lead 自己的队列。 */
export type HoldWorkerQueuedMessageResult =
  | { ok: true; workerId: string | null; queuedMessageId: string }
  | WorkerQueuedMessageFailure;

export type ListWorkerQueuedMessagesResult =
  | UnsupportedQueueSnapshot
  | {
      ok: true;
      /** null = Lead 自己的输入队列。 */
      workerId: string | null;
      workerSessionId: string;
      status: OrcaWorkerStatus | 'lead';
      isWorking: boolean;
      willQueue: boolean;
      queuePaused: boolean;
      /** 队列里有用户设置的停点:排队条目不会自动执行,直到用户恢复。 */
      queueHeld: boolean;
      messages: WorkerQueuedMessageSnapshot[];
    }
  | { ok: false; errorCode: 'WORKER_NOT_FOUND' | 'INTERNAL'; message: string };

export type MergeWorkerQueuedMessagesResult =
  | {
      ok: true;
      workerId: string;
      queuedMessageId: string;
      messages: WorkerQueuedMessageSnapshot[];
    }
  | {
      ok: false;
      errorCode: WorkerQueuedMessageFailureCode;
      message: string;
      messages?: WorkerQueuedMessageSnapshot[];
    };

/** How the Lead took an accepted Worker report; queued reports can still be withdrawn. */
export interface WorkerReportReceipt {
  delivered: boolean;
  queuedMessageId?: string;
  /** 本次回报携带的结构化状态；缺省 = 旧自由文本回报。 */
  report?: OrcaStructuredWorkerReport;
}

export type WorkerReportWithdrawalStanding = 'covered' | 'last' | 'other-assignment' | 'untracked';

/** worker turn 终止后由 register.ts 的事件 adapter 回调 service。 */
export interface WorkerTerminalTurnParams {
  sessionId: string;
  status: 'done' | 'error';
  finalText: string;
  /** Provider/session diagnostic used when an error turn has no assistant output. */
  diagnostic?: string;
  capture?: WorkerTerminalTurnCapture;
  /** Visible message clientId of the ending Worker turn, used as the auto-bridge source jump anchor. */
  sourceMessageClientId?: string;
  remoteReport?: RemoteWorkerReportContext;
}

/** INPUT_STOP / ABORT_SESSION 记录的手动中断快照，用来让 terminal handler 静默收尾。 */
export interface OrcaManualInterruptSnapshot {
  markedAt: number;
  reason: string;
}

export interface WorkerTerminalTurnCapture {
  sessionId: string;
  manualInterrupt: OrcaManualInterruptSnapshot | null;
  /** Opaque identity of the auto-bridge state that belongs to the ending turn. */
  autoBridgeIdentity: object | null;
  runtime?: { getTurnGeneration?(): number } | null;
  turnGeneration?: number;
  /** Active input clientId captured before `onTurnEnd` clears it, for auto-bridge source navigation. */
  sourceMessageClientId?: string;
}

/** The coordinator restored the exact failed input before vendor dispatch. Its
 * replacement runtime (or absence) now fences the held assignment terminal. */
export function rebaseRestoredWorkerTerminal(
  capture: WorkerTerminalTurnCapture | undefined,
  runtime: WorkerTerminalTurnCapture['runtime'],
): WorkerTerminalTurnCapture | undefined {
  return capture ? { ...capture, runtime: runtime ?? null, turnGeneration: runtime?.getTurnGeneration?.() } : undefined;
}

export interface OrcaDeliveryPermissionBaseline {
  mode: string;
  planEnabled: boolean;
}

export interface OrcaDeliverySessionRowSnapshot {
  status: string;
  sideChatClosePending?: boolean;
  clearedAt: number | null;
  permissionMode: string;
  planModeEnabled: boolean;
}

export interface OrcaDeliveryLiveSnapshot {
  stablePermissionModeState: { mode: string | null } | null;
  stablePlanModeState: { enabled: boolean } | null;
}

export type OrcaDeliveryVerdict = 'ok' | 'task-gone' | 'permissions-changing' | 'permissions-changed';

/**
 * Baselines captured at admission, each tagged with the source it belongs to: a resumed runtime
 * can run a permission mode the persisted row does not carry, so they must never be shared.
 */
export function captureOrcaDeliveryBaselines(input: {
  row: OrcaDeliverySessionRowSnapshot | null;
  live: OrcaDeliveryLiveSnapshot | null;
}): {
  clearedAtAtCapture: number | null;
  persistedAtCapture: OrcaDeliveryPermissionBaseline | null;
  liveAtCapture: OrcaDeliveryPermissionBaseline | null;
} {
  const livePermission = input.live?.stablePermissionModeState;
  const livePlan = input.live?.stablePlanModeState;
  return {
    clearedAtAtCapture: input.row?.clearedAt ?? null,
    persistedAtCapture: input.row
      ? { mode: input.row.permissionMode, planEnabled: input.row.planModeEnabled }
      : null,
    liveAtCapture: livePermission?.mode && livePlan
      ? { mode: livePermission.mode, planEnabled: livePlan.enabled }
      : null,
  };
}

/**
 * Delivery-scope decision for a dispatch accepted after the caller's turn ended.
 * Durable facts only, and each permission baseline is compared against its own source: a resumed
 * runtime may run a mode the persisted row does not carry, so mixing baselines cancels valid work.
 */
export function evaluateOrcaDeliveryScope(input: {
  /** Cleared boundary captured at admission (`null` when the row was already missing). */
  clearedAtAtCapture: number | null;
  persistedAtCapture: OrcaDeliveryPermissionBaseline | null;
  liveAtCapture: OrcaDeliveryPermissionBaseline | null;
  row: OrcaDeliverySessionRowSnapshot | null;
  live: OrcaDeliveryLiveSnapshot | null;
}): OrcaDeliveryVerdict {
  const { row, live } = input;
  // Ordinary archives keep the team. A linked follow-up's archive fences
  // delivery as soon as the host commits it, including during Worker shutdown.
  if (!row || row.status === 'deleted' || row.sideChatClosePending
    || row.clearedAt !== input.clearedAtAtCapture) return 'task-gone';
  if (live) {
    const permission = live.stablePermissionModeState;
    const plan = live.stablePlanModeState;
    // A permission/Plan switch in flight is a live revocation: never start work on the old one.
    if (!permission?.mode || !plan) return 'permissions-changing';
    if (!input.liveAtCapture
      || permission.mode !== input.liveAtCapture.mode
      || plan.enabled !== input.liveAtCapture.planEnabled) return 'permissions-changed';
    return 'ok';
  }
  // A released runtime is not a revocation by itself, but the row is then the only authority.
  if (!input.persistedAtCapture
    || row.permissionMode !== input.persistedAtCapture.mode
    || row.planModeEnabled !== input.persistedAtCapture.planEnabled) return 'permissions-changed';
  return 'ok';
}

/** service 的 I/O 边界。register.ts 只负责把 DB、Maker、IPC broadcast 作为依赖组合进来。 */
export interface OrcaTeamServiceDeps {
  captureControlAuthority?(leadSessionId: string): Promise<() => Promise<void>>;
  /**
   * Delivery-scope authority for callbacks that may settle after the caller's turn ended
   * (queued acceptance, terminal-time retries). Round-scoped authority is already expired there.
   */
  captureDeliveryAuthority?(leadSessionId: string): Promise<() => Promise<void>>;
  getWorkerLinkBySessionId(workerSessionId: string): Promise<OrcaWorkerLinkSnapshot | null>;
  getWorkerLinkByWorkerId(workerId: string): Promise<OrcaWorkerLinkSnapshot | null>;
  listWorkersByLead(leadSessionId: string): Promise<OrcaWorkerRecordSnapshot[]>;
  getLiveSession(sessionId: string): {
    isTurnRunning(): boolean;
    getTurnGeneration?(): number;
    hasLiveBackgroundWork?(): Promise<boolean>;
  } | null;
  resumeWorkerSession(
    worker: OrcaWorkerRecordSnapshot,
    link: OrcaWorkerLinkSnapshot,
  ): Promise<void>;
  /**
   * 任务登记了尚未落地的 Agent／模型／来源选择(下一次发送时生效)。此时不按数据库里的旧路线
   * 唤醒休眠的 Worker：派发会先应用这次选择，再在新路线上启动。
   */
  hasPendingAgentSwitch?(sessionId: string): boolean;
  /** 修订 worker 的 role/label；label 唯一性由 store 的唯一索引把关。 */
  updateWorkerIdentity: (input: {
    workerId: string;
    role: string;
    label: string | null;
    previousRole: string;
    previousLabel: string | null;
  }) => Promise<{ ok: true } | { ok: false; errorCode: 'NOT_FOUND' | 'DUPLICATE_LABEL' }>;
  /** 取消该 worker session 尚未落地的后台唤醒（focus 预热）；释放 runtime 前调用。 */
  cancelWorkerResume?(sessionId: string): void;
  updateWorkerStatus(workerId: string, status: OrcaWorkerStatus, latestReport?: OrcaStructuredWorkerReport | null): Promise<void>;
  /** 只落最新结构化回报，不改状态（progress 与已映射过的终态用）。 */
  setWorkerLatestReport(workerId: string, latestReport: OrcaStructuredWorkerReport | null): Promise<void>;
  markWorkerIdle(workerId: string): Promise<void>;
  markWorkerIdleIfStatus(workerId: string, expectedStatus: 'done'): Promise<boolean>;
  restoreWorkerDoneIfIdle(workerId: string): Promise<boolean>;
  closeWorkerSession(sessionId: string, beforeClose?: () => Promise<void>, intent?: 'archive'): Promise<void>;
  /** 与 Session.send reservation 原子互斥；false 表示 direct send/turn 已先取得会话。 */
  closeWorkerSessionIfIdle(sessionId: string, sendLockHeld?: boolean, options?: { intent: 'explicit-release' }): Promise<boolean>;
  /** pending / dispatch-boundary / recovery 输入任一存在时返回 true。 */
  hasPendingWorkerInput(sessionId: string): Promise<boolean>;
  /** send_to_session 的恢复/直发锁覆盖 bootstrap 到 Session.send reservation 的窗口。 */
  hasSendToSessionLock(sessionId: string): boolean;
  withSessionSendLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
  archiveWorkerSession(sessionId: string, beforeMutation?: () => Promise<void>): Promise<void>;
  getManualInterrupt(sessionId: string): OrcaManualInterruptSnapshot | null;
  clearManualInterrupt(sessionId: string): void;
  restoreManualInterrupt(sessionId: string, snapshot: OrcaManualInterruptSnapshot): void;
  /** 归档后清理手动中断跟踪，避免 stale mark 影响后续同 id 恢复。 */
  forgetWorkerSession?(sessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
  /** The Lead's last outstanding worker report was delivered or discarded. */
  onLeadWorkerReportsSettled?(leadSessionId: string): void;
  dispatchWorkerMessage(params: {
    targetSessionId: string;
    message: string;
    workerId: string;
    delivery?: 'queue' | 'steer';
    initialTask?: boolean;
    imagePaths?: string[];
    hostContinuation?: DispatchWorkerTaskParams['hostContinuation'];
    dispatchMeta: {
      source: string;
      context: string;
    };
    onAccepted?: () => void | Promise<void>;
    onAcceptedRollback?: () => void | Promise<void>;
    onAcceptedCommit?: () => void | Promise<void>;
  }): Promise<DispatchWorkerMessageResult>;
  reserveWorkerMessage(params: {
    targetSessionId: string;
    message: string;
    workerId: string;
    dispatchMeta: { source: string; context: string };
    beforeReserve?: () => Promise<void>;
    /** 同步发起停止；远端适配器等待返回票据，本机仍在 drain 调度前同步调用。 */
    onReserved?: () => void | Promise<void>;
    onAccepted?: () => void | Promise<void>;
    onAcceptedRollback?: () => void | Promise<void>;
    onAcceptedCommit?: () => void | Promise<void>;
  }): Promise<DispatchWorkerMessageResult>;
  requestWorkerInterrupt(sessionId: string): Promise<{
    stopOutcome: WorkerInterruptStopOutcome;
    queuePaused: boolean;
  }>;
  /** Synchronous coordinator projection used when the stop adapter cannot return a result. */
  getWorkerQueuePaused(sessionId: string): boolean;
  /** Optional active input clientId reader captured before `onTurnEnd` clears turn state. */
  getActiveInputClientId?(sessionId: string): string | null;
  /** 目标队列是否有用户停点(held):给排队回执说明「本条不会自动执行」。 */
  getWorkerQueueHeld(sessionId: string): boolean;
  /** 把队列停点挂到指定条目(宿主侧操作;异步实现时等持久化闸门收口)。 */
  holdQueuedMessage(sessionId: string, clientId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
  /** 清掉目标队列上的停点(宿主侧操作;异步实现时等持久化闸门收口)。 */
  releaseQueueHold(sessionId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
  sendAutoBridgeToLead(
    leadSessionId: string,
    message: string,
    workerId: string,
    report?: WorkerTerminalTurnParams['remoteReport'],
    reportClientId?: string,
    sourceMessageClientId?: string,
  ): Promise<{ accepted: boolean; reportRejected?: true; deliveryUnknown?: true }>;
  /**
   * 读取目标 session 输入队列的当前快照(pendingQueue + steering 中的 clientId)。
   * 实现方(register.ts)须先 ensureQueueRestored 再读,保证崩溃恢复条目可见。
   */
  getSessionQueueSnapshot(sessionId: string): Promise<{
    pendingQueue: AgentInputQueuedMessage[];
    steeringClientIds: string[];
    consumingClientIds: string[];
    /** Full visible queue, including pre-dispatch active/direct-steering rows. */
    inspectionMessages?: WorkerQueuedMessageSnapshot[];
    isWorking: boolean;
    willQueue: boolean;
    queuePaused: boolean;
    /** 队列里是否存在用户停点(由 pendingQueue 的 held 字段投影)。 */
    queueHeld?: boolean;
  } | UnsupportedQueueSnapshot>;
  /** Strict restore gate for atomic merge; false means no mutation is allowed. */
  ensureWorkerQueueRestored(sessionId: string): Promise<boolean | UnsupportedQueueSnapshot>;
  /** 从队列移除一条排队消息;实现方必须走 coordinator.remove(带 discard settle)。返回是否真的移除。 */
  removeQueuedMessage(sessionId: string, clientId: string, expected?: AgentInputQueuedMessage): boolean;
  /** 整条替换一条排队消息(同 clientId 原位替换);steering / 已派发返回 false。 */
  replaceQueuedMessage(sessionId: string, clientId: string, next: AgentInputQueuedMessage, expected?: AgentInputQueuedMessage): boolean;
  steerStoredQueuedMessage(sessionId: string, clientId: string): Promise<QueuedSteerOutcome>;
  moveQueuedMessage(sessionId: string, clientId: string, position: number): number | null | 'locked';
  mergeQueuedMessages(
    sessionId: string,
    clientIds: readonly string[],
    buildReplacement: (
      targets: readonly AgentInputQueuedMessage[],
    ) => AgentInputQueuedMessage | null,
  ): boolean;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

/** Orca worker 生命周期服务。错误以结构化 result 返回，IPC adapter 再转 throwIpcError。 */
export interface OrcaTeamService {
  /** 可信内部路径：只供 lifecycle / host 对已解析 worker 派活，不做外部 caller 校验。 */
  dispatchWorkerTask(params: DispatchWorkerTaskParams, assertCurrent?: () => Promise<void>): Promise<DispatchWorkerTaskResult>;
  /** 外部调用边界：按 caller lead 校验 worker 可见性。内部可信派活请用 dispatchWorkerTask。 */
  sendToWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
  }, assertCurrent?: () => Promise<void>): Promise<SendToWorkerResult>;
  /** Sole public entry for replacing the active worker turn. */
  interruptWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
  }): Promise<InterruptWorkerResult>;
  /** 外部调用边界：按 caller lead 校验 worker 可见性。 */
  idleWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    expectedStatus?: 'done';
  }, opts?: { deferredRetry?: boolean; assertCurrent?: () => Promise<void>; assertDeliveryCurrent?: () => Promise<void> }): Promise<OrcaOkResult>;
  /** 外部调用边界：按 caller lead 校验 worker 可见性。 */
  archiveWorker(params: { callerLeadSessionId: string; workerId: string; onlyIfIdle?: boolean; beforeArchive?: () => Promise<void> }): Promise<OrcaOkResult>;
  /** 外部调用边界：修改 worker 的展示角色名(role)与 team 内唯一标识(label)，不改执行单元本身。 */
  updateWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    role?: string;
    label?: string;
  }): Promise<UpdateWorkerResult>;
  /** 外部调用边界：只在 Lead 自己的 Worker 里按 worker_id / session_id 找到目标(换模型等任务级操作用)。 */
  resolveWorkerSession(params: { callerLeadSessionId: string; workerId: string }): Promise<
    | { ok: true; workerId: string; sessionId: string }
    | { ok: false; errorCode: 'WORKER_NOT_FOUND' | 'INTERNAL'; message: string }
  >;
  /** 外部调用边界：列出目标 worker 输入队列中的排队消息(lead 自己的条目含正文)。 */
  /** workerRef 省略时读取 Lead 自己的输入队列(Worker 回报在 Lead 忙时排在这里)。 */
  listWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }): Promise<ListWorkerQueuedMessagesResult>;
  /** 外部调用边界：修改一条尚未派发的 lead 排队消息(整条正文替换,按原派发格式重建)。 */
  updateWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
    message: string;
  }): Promise<WorkerQueuedMessageControlResult>;
  /** 外部调用边界：撤回一条尚未派发的 lead 排队消息(经 coordinator remove 结清 accepted 暂存)。 */
  cancelWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
  }): Promise<WorkerQueuedMessageControlResult>;
  mergeWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageIds: string[];
    message: string;
  }): Promise<MergeWorkerQueuedMessagesResult>;
  /** 把一条 Orca 排队消息插进目标当前 turn;workerRef 省略时作用于 Lead 自己的队列。 */
  steerWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }): Promise<SteerWorkerQueuedMessageResult>;
  moveWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
    position: number;
  }): Promise<MoveWorkerQueuedMessageResult>;
  holdWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }): Promise<HoldWorkerQueuedMessageResult>;
  releaseOwnQueueHold(params: {
    callerLeadSessionId: string;
  }): Promise<{ ok: true; released: true } | WorkerQueuedMessageFailure>;
  captureWorkerText(sessionId: string, text: string, opts?: { isFinal?: boolean }): void;
  clearAutoBridgeState(sessionId: string): void;
  /**
   * 会话终结时丢掉它名下的内存账（派发凭据 + 提醒去重）。两端（Desktop/Host）的
   * 会话关闭都从这里收口：账由本服务写下，回收就挂在本服务上，而不是某个宿主
   * 启动器自己的关闭路径——否则换个宿主，账本就永久留在进程内存里。
   */
  forgetSessionMemoryState(sessionId: string): void;
  /**
   * The receipt says how an accepted report was taken: delivered to the Lead now (direct send or
   * same-turn steer) or waiting in the Lead's queue under `queuedMessageId`. It only feeds
   * `workerReportWithdrawalStanding`.
   */
  captureLocalWorkerReport(
    sessionId: string,
    expectedTurn?: { turnGeneration?: number; runtime?: unknown },
  ): (accepted: boolean, receipt?: WorkerReportReceipt) => Promise<void>;
  /**
   * Cross-device variant of the same receipt path (latest_report projection, six-state
   * outcome mapping, queue-source registration) that does NOT settle the Lead
   * obligation: settlement of the reported inputs belongs to the remote runtime
   * (runReportDelivery's settleTeam), which owns the dispatched inputs it captured.
   */
  persistWorkerReportOutcome(
    sessionId: string,
    expectedTurn?: { turnGeneration?: number; runtime?: unknown },
  ): (accepted: boolean, receipt?: WorkerReportReceipt) => Promise<void>;
  /**
   * What withdrawing this queued report would do to the Worker's current assignment. Accepting a
   * report (even into the queue) settles the duty to report, so nothing is auto-bridged later:
   * - `covered`: the assignment has another accepted report, queued or already read;
   * - `last`: it is the assignment's only report — withdrawing it leaves the Lead uninformed;
   * - `other-assignment`: it belongs to an earlier assignment; the current one still reports;
   * - `untracked`: no Lead assignment is running (direct user turn, or state lost on restart).
   */
  workerReportWithdrawalStanding(
    sessionId: string,
    queuedMessageId: string,
  ): WorkerReportWithdrawalStanding;
  /** A queued report left the Lead's queue undelivered (withdrawn, merged away, Stop, clear). */
  forgetWorkerQueuedReports(sessionId: string, queuedMessageIds: readonly string[]): void;
  /**
   * A merge kept `queuedMessageId` in place of reports that belonged to the current assignment:
   * it now carries that assignment's report. No-op without a running assignment.
   */
  adoptWorkerQueuedReport(sessionId: string, queuedMessageId: string): void;
  /** Execution-device settlement retains its existing durable done semantics. */
  settleReportedWorker(
    capture: WorkerTerminalTurnCapture,
    commit?: (markWorkerDone: boolean) => Promise<boolean>,
  ): Promise<void>;
  /** True while an accepted worker task still owes this Lead its report. */
  hasPendingWorkerReports(leadSessionId: string): boolean;
  restoreWorkerPendingReport(sessionId: string, input: { workerId: string; leadSessionId: string }): void;
  handleWorkerTurnStarted(sessionId: string): Promise<void>;
  /** 只落库、不派发、不结算的结构化进度回报。 */
  recordWorkerReport(
    sessionId: string,
    report: OrcaStructuredWorkerReport,
    expectedTurn?: { turnGeneration?: number; runtime?: unknown; assignment?: number },
  ): Promise<void>;
  /** 入口即冻结的回合身份（类 A 守卫）：宿主桥在 handler 第一行捕获后传入各持久化通道。 */
  captureWorkerTurnIdentity(
    sessionId: string,
  ): { turnGeneration?: number; runtime?: unknown; assignment?: number };
  /** 排队回报被改写/撤回/合并后，若投影正来自其中一条，投影必须失效。 */
  workerReportQueuedContentMutated(sessionId: string, queuedMessageIds: readonly string[]): Promise<void>;
  captureWorkerTerminalTurn(sessionId: string): WorkerTerminalTurnCapture;
  /** Synchronous product boundary; never call for a suppressed vendor terminal. */
  noteWorkerProductTerminal(capture: WorkerTerminalTurnCapture | undefined): void;
  handleWorkerTerminalTurn(params: WorkerTerminalTurnParams): Promise<void>;
}

/**
 * 一轮的结构化回报账：已接受的结论、已映射的结论、真实终态、终态是否已观测。
 * 派活轮（AutoBridgeState）与直连轮（directTurnOutcomes）共用这一本账、同一组字段、
 * 同一套结算规则——两套实现各写各的，同一条规则就会在两侧漂移。
 * 账随轮存活：应用结论不删账（删了同轮迟到的 progress 就能覆盖结论），只在下一轮开始时清。
 */
interface WorkerTurnLedger {
  /** 本轮已接受的结论。非 progress 的状态已在收到回报时结算欠回报。 */
  structuredReport?: OrcaStructuredWorkerReport;
  /** 已按六态映射过的那份回报（引用比较）；同轮后续新结论仍要逐条映射。 */
  appliedReport?: OrcaStructuredWorkerReport;
  /** 本轮真实终态；晚到回报按它映射，避免覆盖 error。 有值即代表终态已观测。 */
  terminalStatus?: 'done' | 'error';
}

/** 结论已入账（且非 progress）：同轮迟到的 progress 只能当遥测，不得覆盖结论。 */
function ledgerHasConclusion(ledger: WorkerTurnLedger | undefined): boolean {
  return Boolean(ledger?.structuredReport) && ledger!.structuredReport!.state !== 'progress';
}

/** 这份结论是否已映射过（引用比较）：映射过一次不再重复映射。 */
function ledgerConclusionMapped(ledger: WorkerTurnLedger | undefined, report: OrcaStructuredWorkerReport): boolean {
  return ledger?.appliedReport === report;
}

/** ready/inFlight 与对象身份共同保证极速 terminal 与重派活不会重复 bridge 或删错状态。 */
interface AutoBridgeState extends WorkerTurnLedger {
  pending: boolean;
  /** latest_report 投影来自哪条排队回报；该条被改写/撤回/合并时投影必须失效。 */
  latestReportQueuedId?: string;
  /** Reports of this assignment that reached the Lead directly or by same-turn steer. */
  deliveredReports: number;
  /**
   * Reports of this assignment accepted into the Lead's queue. An id stays after the Lead
   * drains it (that is a delivery) and is dropped only when the report is discarded undelivered.
   */
  queuedReportIds: Set<string>;
  reportsInFlight: Set<Promise<void>>;
  terminalObserved: boolean;
  productTerminal?: Pick<WorkerTerminalTurnCapture, 'runtime' | 'turnGeneration'>;
  ready: boolean;
  inFlight: boolean;
  workerId: string;
  leadSessionId: string;
  capturedText: string;
  retryAfterRejectedDelivery: boolean;
  /** 该 assignment 的 worker turn 已被观测开始；fresh 槽不得接受非 progress 结论（codex 4817377253）。 */
  turnStarted: boolean;
  deferred?: {
    status: 'done' | 'error';
    finalText: string;
    diagnostic?: string;
    sourceMessageClientId?: string;
    remoteReport?: WorkerTerminalTurnParams['remoteReport'];
  };
}

const MAX_CAPTURED_TEXT = 8192;

/**
 * switch_focus 专用的 worker 解析：worker_id / session_id 优先精确匹配，label 兜底。
 * 与 resolveWorkerRef（send/idle/archive 等 mutation 工具，只认 worker_id / session_id）
 * 故意不同——focus 是纯 UI 操作，额外接受人类友好的 label。命中返回该 worker，否则 null。
 */
export function findFocusTargetWorker<
  T extends { id: string; sessionId: string; label: string | null },
>(workers: readonly T[], ref: string): T | null {
  const canonicalLabel = ref.toLowerCase();
  return (
    workers.find((w) => w.id === ref || w.sessionId === ref) ??
    workers.find((w) => w.label?.toLowerCase() === canonicalLabel) ??
    null
  );
}

export function createOrcaTeamService(deps: OrcaTeamServiceDeps): OrcaTeamService {
  // 回报投影的来源追踪：排队消息在 Worker 结束后仍可被改写，而终态处理会清掉
  // autoBridge 条目；这里独立记录「面板上的 latest_report 来自哪条排队消息」，
  // 保证改写检测覆盖整个可编辑期间（命中后删除）。
  const pendingReportSourceBySession = new Map<string, string>();

  /**
   * 投影写进 worker 行时同步登记来源（没排队来源就是直发/插话回报，清掉旧来源）。
   * 终态收尾会清掉派活条目，来源只存在这里；丢了就再也没法在队列内容被改写时作废这份投影。
   */
  function recordPendingReportSource(sessionId: string, queuedMessageId: string | undefined): void {
    if (queuedMessageId) pendingReportSourceBySession.set(sessionId, queuedMessageId);
    else pendingReportSourceBySession.delete(sessionId);
  }
  const autoBridge = new Map<string, AutoBridgeState>();
  // Assignment epoch（codex 4817149691）：排队派活被接受换槽时递增。
  // runtime turnGeneration 不因排队装载推进，迟到回执的对账需要这一层。
  const assignmentEpochBySession = new Map<string, number>();
  // 被换出的 AutoBridgeState 在槽期间拥有的 epoch（换槽瞬间值）。回滚恢复旧
  // state 时用它还原对账基线：greptile 4817158130 指出 rollbackPending 只恢复
  // 槽位不还原 epoch，旧 assignment 的迟到回执会被误拒。
  const epochByRetiredState = new WeakMap<AutoBridgeState, number>();
  // 直连轮（无派活）的账本：与派活轮共用 WorkerTurnLedger 的字段与结算规则。
  // 回报与真实终态谁后到谁补全，按 turnGeneration 归属；保证 error 终态不被 ready 预写洗掉、
  // 迟到 progress 不覆盖已落库结论。
  const directTurnOutcomes = new Map<string, WorkerTurnLedger & { turnGeneration?: number }>();
  const queueControl = createSessionQueueControlService({
    getSnapshot: deps.getSessionQueueSnapshot,
    replaceQueuedMessage: deps.replaceQueuedMessage,
    removeQueuedMessage: deps.removeQueuedMessage,
    steerQueuedMessage: deps.steerStoredQueuedMessage,
    moveQueuedMessage: deps.moveQueuedMessage,
    holdQueuedMessage: deps.holdQueuedMessage,
    releaseQueueHold: deps.releaseQueueHold,
  });
  /** Per-worker transition tails serialize dispatch reservations against implicit done acknowledgement. */
  const workerTransitionTails = new Map<string, Promise<void>>();
  /**
   * Per-worker identity tails serialize rename read-modify-write；否则 UI 改 role 与 Lead 改 label
   * 并发的两个请求会各自基于同一份旧快照回写完整 role+label，后者静默覆盖前者。
   */
  const workerIdentityTails = new Map<string, Promise<void>>();
  /** Active dispatch count stays positive from pre-resume reservation through host dispatch settlement. */
  const activeWorkerDispatches = new Map<string, number>();
  type ProvisionalDispatchSettlement =
    | { outcome: 'committed' }
    | {
        outcome: 'rolled-back';
        /** Manual identity that owns the restored previous terminal after rollback. */
        manualInterrupt: OrcaManualInterruptSnapshot | null;
      };
  interface ProvisionalDispatchState {
    currentPending: AutoBridgeState;
    previousPendingIdentity: AutoBridgeState | null;
    /** Several accepted assignments can prepare the same native turn. */
    previousProvisional?: ProvisionalDispatchState;
    previousManualInterrupt: OrcaManualInterruptSnapshot | null;
    settlement: Promise<ProvisionalDispatchSettlement>;
    resolveSettlement: (settlement: ProvisionalDispatchSettlement) => void;
  }
  /** accepted is provisional until the queued item crosses the vendor dispatch boundary. */
  const provisionalDispatches = new Map<string, ProvisionalDispatchState>();
  function findProvisionalPrevious(sessionId: string, identity: object | null): ProvisionalDispatchState | undefined {
    for (let provisional = provisionalDispatches.get(sessionId); provisional; provisional = provisional.previousProvisional) {
      if (provisional.previousPendingIdentity === identity) return provisional;
    }
    return undefined;
  }
  /**
   * (#3153) done 确认被「同 turn 仍在收尾」拒绝(active turn / send in progress)时登记,
   * 在该 turn 的 terminal 边界重试一次。fire-once:重试前即消费,不因重试失败重登记——
   * 下一次 done 广播仍会走 renderer 的可见性 ack 路径。done 的产品语义是
   * 「保持到用户看到为止」,所以只在 renderer 已尝试过确认时补收口,不做无条件自动 ack。
   */
  const deferredDoneAcknowledgements = new Map<string, { assertDeliveryCurrent?: () => Promise<void> }>();
  const deferDoneAcknowledgement = (workerId: string, assertDeliveryCurrent?: () => Promise<void>) => {
    // An independent UI acknowledgement must not acquire a model caller's guard.
    if (!deferredDoneAcknowledgements.has(workerId) || deferredDoneAcknowledgements.get(workerId)?.assertDeliveryCurrent) {
      deferredDoneAcknowledgements.set(workerId, { assertDeliveryCurrent });
    }
  };

  /**
   * Deferred retries run at a later terminal boundary, where the issuing turn's guard is gone.
   * A failed snapshot capture keeps the existing guard rather than failing the call.
   */
  const captureDeferredAuthority = async (
    leadSessionId: string,
    opts?: { assertCurrent?: () => Promise<void>; assertDeliveryCurrent?: () => Promise<void> },
  ): Promise<(() => Promise<void>) | undefined> => {
    // An independent UI acknowledgement carries no caller authority: it must keep the
    // no-credential semantics, otherwise a later permission change strands the worker on done.
    if (!opts?.assertCurrent && !opts?.assertDeliveryCurrent) return undefined;
    return opts.assertDeliveryCurrent
      ?? await deps.captureDeliveryAuthority?.(leadSessionId).catch(() => undefined)
      ?? opts.assertCurrent;
  };

/**
 * 结构化回报到 worker 状态与持久化的**唯一**映射点。
 * 必须只由持有该派活的同一临界区调用；两次调用是幂等重放（最新一份回报覆盖旧的一份）。
 * waiting 不进入完成待确认；dropped 无人工动作；blocked 等人回答但仍属正常终态；
 * ready 跟随轮次真实终态；failed 才是执行异常。
 */
  // 六态映射核心：只依赖 worker 行标识，Lead 派活轮与直连轮都能走。
  /**
   * 类 A 守卫（codex 7ASlgi 2026-12-07）：把 handler 入口冻结的身份与当前运行态对账。
   * runtime 换人或轮次代号已推进 = 这份数据属于旧回合，任何投影/映射/结算都不再落。
   */
  function turnIdentityIsStale(
    sessionId: string,
    expectedTurn: { turnGeneration?: number; runtime?: unknown; assignment?: number } | undefined,
  ): boolean {
    if (!expectedTurn) return false;
    // Assignment 先于 runtime：排队派活被接受即换槽（epoch+1），此刻 runtime
    // 轮次代号还没动。捕获后的迟到回执不许结算到新 assignment 的槽位。
    if (
      expectedTurn.assignment !== undefined &&
      (assignmentEpochBySession.get(sessionId) ?? 0) !== expectedTurn.assignment
    ) {
      return true;
    }
    const live = deps.getLiveSession(sessionId);
    if (expectedTurn.runtime !== undefined && expectedTurn.runtime !== live) return true;
    if (!live) return false;
    const current = live.getTurnGeneration?.();
    if (expectedTurn.turnGeneration !== undefined && current !== undefined) {
      return current !== expectedTurn.turnGeneration;
    }
    return false;
  }

  async function applyReportOutcome(
    workerId: string,
    leadSessionId: string,
    report: OrcaStructuredWorkerReport,
    turnStatus: 'done' | 'error',
  ): Promise<void> {
    // progress 只描述进度，不是本轮结论：它不能占用映射名额，否则晚到的 waiting /
    // blocked / dropped 会因 reportApplied 被跳过，永久停在 done 且面板不更新。
    if (report.state === 'progress') return;
    await deps.setWorkerLatestReport(workerId, report);
    switch (report.state) {
      case 'waiting':
        await deps.markWorkerIdle(workerId);
        break;
      case 'dropped':
        await deps.updateWorkerStatus(workerId, 'done', report);
        break;
      case 'blocked':
        // 一轮干净结束、只是在等人回答：不是执行异常。
        await deps.updateWorkerStatus(workerId, 'done', report);
        break;
      case 'failed':
        await deps.updateWorkerStatus(workerId, 'error', report);
        break;
      case 'ready':
      default:
        await deps.updateWorkerStatus(workerId, turnStatus, report);
        break;
    }
    deps.broadcastOrcaWorkerChanged(leadSessionId);
  }

  async function applyWorkerReportState(
    state: AutoBridgeState,
    report: OrcaStructuredWorkerReport,
    turnStatus: 'done' | 'error',
  ): Promise<void> {
    await applyReportOutcome(state.workerId, state.leadSessionId, report, turnStatus);
    state.appliedReport = report;
  }

  async function withWorkerTransition<T>(
    workerId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = workerTransitionTails.get(workerId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    workerTransitionTails.set(workerId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (workerTransitionTails.get(workerId) === current) {
        workerTransitionTails.delete(workerId);
      }
    }
  }

  async function reserveWorkerDispatch(workerId: string): Promise<void> {
    await withWorkerTransition(workerId, async () => {
      activeWorkerDispatches.set(workerId, (activeWorkerDispatches.get(workerId) ?? 0) + 1);
    });
  }

  async function releaseWorkerDispatch(workerId: string): Promise<void> {
    await withWorkerTransition(workerId, async () => {
      const remaining = (activeWorkerDispatches.get(workerId) ?? 1) - 1;
      if (remaining > 0) activeWorkerDispatches.set(workerId, remaining);
      else activeWorkerDispatches.delete(workerId);
    });
  }

  function setPending(
    sessionId: string,
    input: { workerId: string; leadSessionId: string },
  ): AutoBridgeState {
    const state: AutoBridgeState = {
      pending: true,
      deliveredReports: 0,
      queuedReportIds: new Set(),
      reportsInFlight: new Set(),
      terminalObserved: false,
      ready: false,
      inFlight: false,
      workerId: input.workerId,
      leadSessionId: input.leadSessionId,
      capturedText: '',
      retryAfterRejectedDelivery: false,
      turnStarted: false,
    };
    const retired = autoBridge.get(sessionId);
    if (retired && !epochByRetiredState.has(retired)) {
      epochByRetiredState.set(retired, assignmentEpochBySession.get(sessionId) ?? 0);
    }
    assignmentEpochBySession.set(sessionId, (assignmentEpochBySession.get(sessionId) ?? 0) + 1);
    autoBridge.set(sessionId, state);
    return state;
  }

  function hasPendingWorkerReports(leadSessionId: string): boolean {
    for (const state of autoBridge.values()) {
      if (state.pending && state.leadSessionId === leadSessionId) return true;
    }
    return false;
  }

  function settlePendingReport(state: AutoBridgeState): void {
    if (!state.pending) return;
    state.pending = false;
    state.deferred = undefined;
    state.retryAfterRejectedDelivery = false;
    if (hasPendingWorkerReports(state.leadSessionId)) return;
    try {
      deps.onLeadWorkerReportsSettled?.(state.leadSessionId);
    } catch (err) {
      deps.log.warn('orca lead report settle listener failed', {
        leadSessionId: state.leadSessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function deletePendingReport(sessionId: string): void {
    const removed = autoBridge.get(sessionId);
    if (!removed) return;
    autoBridge.delete(sessionId);
    settlePendingReport(removed);
  }

  function clearRuntimeState(sessionId: string): void {
    deletePendingReport(sessionId);
    deps.clearManualInterrupt(sessionId);
    const provisional = provisionalDispatches.get(sessionId);
    if (provisional) {
      provisionalDispatches.delete(sessionId);
      for (let entry: ProvisionalDispatchState | undefined = provisional; entry; entry = entry.previousProvisional) {
        entry.resolveSettlement({ outcome: 'committed' });
      }
    }
  }

  function rollbackPending(
    sessionId: string,
    current: AutoBridgeState,
    previous: AutoBridgeState | undefined,
  ): boolean {
    if (autoBridge.get(sessionId) !== current) return false;
    if (previous) {
      autoBridge.set(sessionId, previous);
      const restoredEpoch = epochByRetiredState.get(previous);
      if (restoredEpoch !== undefined) {
        assignmentEpochBySession.set(sessionId, restoredEpoch);
      }
      settlePendingReport(current);
    } else {
      deletePendingReport(sessionId);
    }
    return true;
  }

  async function markPendingReady(sessionId: string, current: AutoBridgeState): Promise<void> {
    if (autoBridge.get(sessionId) !== current) return;
    current.ready = true;
    const deferred = current.deferred;
    current.deferred = undefined;
    if (deferred) await bridgeWorkerCompletion(sessionId, deferred, current);
  }

  async function bridgeWorkerCompletion(
    sessionId: string,
    turn: {
      status: 'done' | 'error';
      finalText: string;
      diagnostic?: string;
      sourceMessageClientId?: string;
      remoteReport?: WorkerTerminalTurnParams['remoteReport'];
    },
    state: AutoBridgeState | undefined,
  ): Promise<'accepted' | 'deferred' | 'rejected' | 'skipped'> {
    if (!state) return 'skipped';
    // A manual report may be awaiting host acceptance. Never hold the transition lock
    // across delivery: Lead acceptance can immediately dispatch another Worker turn.
    for (;;) {
      while (state.reportsInFlight.size) await Promise.all([...state.reportsInFlight]);
      const decision = await withWorkerTransition(state.workerId, async () => {
        if (autoBridge.get(sessionId) !== state || !state.pending) return 'skipped' as const;
        // A report can begin while this transition is queued behind another mutation.
        if (state.reportsInFlight.size) return 'wait' as const;
        if (!state.ready) {
          state.deferred = turn;
          return 'deferred' as const;
        }
        if (state.inFlight) return 'skipped' as const;
        state.inFlight = true;
        state.retryAfterRejectedDelivery = false;
        return 'send' as const;
      });
      if (decision === 'wait') continue;
      if (decision !== 'send') return decision;
      break;
    }
    const finalText = turn.finalText.trim() || state.capturedText.trim()
      || turn.diagnostic?.trim() || '(no output captured)';
    const report = turn.status === 'error'
      ? `${ORCA_AUTO_BRIDGE_FAILURE_HEADER}\n\n${finalText}\n\n${buildWorkerFailureRecoveryNote(sessionId)}`
      : `${ORCA_AUTO_BRIDGE_NO_STATE_HEADER}\n\n${finalText}`;
    // 走到这里说明这一轮没有交结构化回报;真交了报告,那份由 send_to_lead 直接送达。
    noteUnreportedRound(sessionId);
    let accepted = false;
    let deliveryUnknown = false;
    try {
      const delivery = turn.sourceMessageClientId
        ? await deps.sendAutoBridgeToLead(
            state.leadSessionId,
            report,
            state.workerId,
            turn.remoteReport,
            undefined,
            turn.sourceMessageClientId,
          )
        : turn.remoteReport
          ? await deps.sendAutoBridgeToLead(state.leadSessionId, report, state.workerId, turn.remoteReport)
          : await deps.sendAutoBridgeToLead(state.leadSessionId, report, state.workerId);
      accepted = delivery.accepted;
      deliveryUnknown = delivery.deliveryUnknown === true;
    } catch (err) {
      deps.log.warn('orca auto-bridge failed', {
        sessionId, err: err instanceof Error ? err.message : String(err),
      });
    }
    return withWorkerTransition(state.workerId, async () => {
      if (autoBridge.get(sessionId) !== state) return 'skipped';
      state.inFlight = false;
      if (accepted || deliveryUnknown || !state.pending) {
        deletePendingReport(sessionId);
        return accepted ? 'accepted' : 'skipped';
      }
      state.retryAfterRejectedDelivery = true;
      return 'rejected';
    });
  }

  /**
   * 该 Worker 排在 Lead 队列里、Lead 还没读到的异常终止自动回报。只认宿主生成的固定开头，
   * Worker 自己写的回报（成果、提问）不在此列；正在投递的不动。
   */
  async function listQueuedFailureNotices(
    leadSessionId: string,
    workerSessionId: string,
  ): Promise<AgentInputQueuedMessage[]> {
    const snapshot = await deps.getSessionQueueSnapshot(leadSessionId);
    if ('errorCode' in snapshot) throw new Error(snapshot.message);
    const busy = new Set([...snapshot.consumingClientIds, ...snapshot.steeringClientIds]);
    return snapshot.pendingQueue.filter((item) =>
      !busy.has(item.clientId)
      && isOrcaCollaborationMessage(item)
      && item.origin.senderSessionId === workerSessionId
      && (item.origin.displayText ?? '').startsWith(ORCA_AUTO_BRIDGE_FAILURE_HEADER));
  }

  /**
   * Lead 已经对这个 Worker 采取了行动（归档，或重新派活），它此前那次异常终止的回报就过期了：
   * 留在队列里只会在之后单独唤醒 Lead 一轮，让它再确认一次「这条已处理」。撤下走 coordinator
   * 的 remove（与 Stop 清队列同一条结清路径），正文由调用方写进本次操作的回执，Lead 不丢信息。
   * 读队列或撤下失败只记日志：这是清理，不能让已经成立的归档或派发变成失败。
   */
  async function withdrawQueuedFailureNotices(
    leadSessionId: string,
    workerSessionId: string,
    only?: readonly AgentInputQueuedMessage[],
  ): Promise<WithdrawnFailureNotice[]> {
    try {
      const candidates = only ?? await listQueuedFailureNotices(leadSessionId, workerSessionId);
      const withdrawn: WithdrawnFailureNotice[] = [];
      for (const item of candidates) {
        if (!deps.removeQueuedMessage(leadSessionId, item.clientId, item)) continue;
        withdrawn.push({
          queuedMessageId: item.clientId,
          text: ((item.origin?.kind === 'orca' ? item.origin.displayText : undefined) ?? item.text)
            .slice(0, MAX_WITHDRAWN_FAILURE_NOTICE_TEXT),
        });
      }
      if (withdrawn.length > 0) {
        deps.log.info('orca withdrew superseded worker failure notices', {
          leadSessionId, workerSessionId, count: withdrawn.length,
        });
      }
      return withdrawn;
    } catch (err) {
      deps.log.warn('orca failed to withdraw superseded worker failure notices', {
        leadSessionId, workerSessionId, err: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  function captureWorkerTerminalTurn(sessionId: string): WorkerTerminalTurnCapture {
    const runtime = deps.getLiveSession(sessionId);
    const activeClientId = deps.getActiveInputClientId?.(sessionId)?.trim() || undefined;
    return {
      sessionId,
      manualInterrupt: deps.getManualInterrupt(sessionId),
      autoBridgeIdentity: autoBridge.get(sessionId) ?? null,
      ...(runtime?.getTurnGeneration ? { runtime, turnGeneration: runtime.getTurnGeneration() } : {}),
      ...(activeClientId ? { sourceMessageClientId: activeClientId } : {}),
    };
  }

  function noteWorkerProductTerminal(capture: WorkerTerminalTurnCapture | undefined): void {
    if (!capture?.runtime) return;
    const current = autoBridge.get(capture.sessionId);
    const previous = findProvisionalPrevious(capture.sessionId, capture.autoBridgeIdentity)?.previousPendingIdentity;
    const state = current === capture.autoBridgeIdentity ? current
      : previous === capture.autoBridgeIdentity ? previous : undefined;
    if (!state) return;
    // Auto-resume can advance the vendor generation within one product turn. Only
    // its unsuppressed terminal closes report ownership, before queued user B starts.
    state.productTerminal ??= { runtime: capture.runtime, turnGeneration: capture.turnGeneration };
  }

  function uniqueWorkers(workers: OrcaWorkerRecordSnapshot[]): OrcaWorkerRecordSnapshot[] {
    const byId = new Map<string, OrcaWorkerRecordSnapshot>();
    for (const worker of workers) {
      byId.set(worker.id, worker);
    }
    return [...byId.values()];
  }

  async function resolveWorkerRef(
    callerLeadSessionId: string,
    ref: string,
  ): Promise<
    | {
        ok: true;
        link: OrcaWorkerLinkSnapshot;
        worker: OrcaWorkerRecordSnapshot;
      }
    | {
        ok: false;
        errorCode: 'NOT_FOUND' | 'INTERNAL';
        message: string;
      }
  > {
    // worker_id 与 session_id 都当 opaque token 精确匹配，只在 caller 自己的 worker 列表内解析。
    const workers = await deps.listWorkersByLead(callerLeadSessionId);
    const matches = uniqueWorkers([
      ...workers.filter((worker) => worker.id === ref),
      ...workers.filter((worker) => worker.sessionId === ref),
    ]);
    if (matches.length === 0) {
      return { ok: false, errorCode: 'NOT_FOUND', message: `worker ${ref} not found` };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        errorCode: 'INTERNAL',
        message: `worker reference ${ref} matched multiple workers`,
      };
    }
    const worker = matches[0]!;
    return {
      ok: true,
      worker,
      link: {
        workerId: worker.id,
        teamId: worker.teamId,
        workerSessionId: worker.sessionId,
        leadSessionId: worker.leadSessionId,
      },
    };
  }

  function workerRefFailureForControl(
    ref: string,
    found: Extract<Awaited<ReturnType<typeof resolveWorkerRef>>, { ok: false }>,
  ): Extract<OrcaOkResult, { ok: false }> {
    if (found.errorCode === 'NOT_FOUND') {
      return { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${ref} not found` };
    }
    return { ok: false, errorCode: found.errorCode, message: found.message };
  }

  async function rollbackAcceptedDispatchState(params: {
    sessionId: string;
    worker: OrcaWorkerRecordSnapshot;
    previousStatus: OrcaWorkerStatus;
    previousLatestReport: OrcaStructuredWorkerReport | null;
    previousPendingReportSource: string | undefined;
    currentPending: AutoBridgeState | undefined;
    previousPending: AutoBridgeState | undefined;
    previousManualInterrupt: OrcaManualInterruptSnapshot | null;
  }): Promise<boolean> {
    if (!params.currentPending) return false;
    const didRollbackPending = rollbackPending(
      params.sessionId,
      params.currentPending,
      params.previousPending,
    );
    if (!didRollbackPending) return false;

    // accepted clears the old mark. A new stop/interrupt during the provisional window owns the
    // current ledger and must not be overwritten by this older rollback.
    if (deps.getManualInterrupt(params.sessionId) === null && params.previousManualInterrupt) {
      deps.restoreManualInterrupt(params.sessionId, params.previousManualInterrupt);
    }

    const workers = await deps.listWorkersByLead(params.worker.leadSessionId);
    const currentWorker = workers.find((worker) => worker.id === params.worker.id);
    if (currentWorker?.status !== 'running') return true;

    // 恢复状态时一并把派活清掉的旧回报还回去，否则标记与问题会从面板上消失。
    await deps.updateWorkerStatus(params.worker.id, params.previousStatus);
    await deps.setWorkerLatestReport(params.worker.id, params.previousLatestReport);
    // 排队回报的来源同样要还回去：否则改写那条排队消息会跳过清理，面板继续显示失效的「等回复」。
    if (params.previousPendingReportSource) {
      pendingReportSourceBySession.set(params.sessionId, params.previousPendingReportSource);
    }
    deps.broadcastOrcaWorkerChanged(params.worker.leadSessionId);
    return true;
  }

  function dispatchFailureFromThrown(
    err: unknown,
    meta: DispatchWorkerTaskParams['dispatchMeta'],
  ): CollabDispatchFailureOutcome {
    return {
      ...createHostSendFailure('SEND_FAILED', err instanceof Error ? err.message : String(err)),
      source: meta.source,
      context: meta.context,
    };
  }

  function sendToWorkerFailureFromDispatchOutcome(
    outcome: CollabDispatchFailureOutcome,
  ): Extract<SendToWorkerResult, { ok: false }> {
    if (outcome.kind === 'host-send') {
      const errorCode: SendToWorkerFailureCode = (() => {
        switch (outcome.code) {
          case 'DELIVERY_UNKNOWN':
            return 'DELIVERY_UNKNOWN';
          case 'SESSION_NOT_FOUND':
            return 'NOT_FOUND';
          case 'SESSION_RUNNING':
          // 凭证切换等待其它 Codex 会话空闲,同属"等会儿再试"语义。
          case 'CREDENTIAL_SWITCH_BUSY':
            return 'BUSY';
          case 'WORKDIR_MISSING':
          case 'LAZY_CREATE_FAILED':
          case 'REHYDRATE_FAILED':
          case 'HOST_NOT_READY':
          case 'SEND_FAILED':
          case 'PLUGIN_TURN_SKIPPED':
          case 'PLUGIN_TURN_BLOCKED':
            return 'AGENT_NOT_READY';
        }
      })();
      const hint = errorCode === 'AGENT_NOT_READY' ? workerRouteFailureHint(outcome.message) : null;
      return {
        ok: false,
        errorCode,
        message: hint ? `${hint}\n${outcome.message}` : outcome.message,
      };
    }
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: outcome.message,
    };
  }

  async function dispatchWorkerTask(
    params: DispatchWorkerTaskParams,
    assertCurrent?: () => Promise<void>,
  ): Promise<DispatchWorkerTaskResult> {
    const link = await deps.getWorkerLinkBySessionId(params.targetSessionId);
    if (!link) {
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure(
            'SESSION_NOT_FOUND',
            `worker session ${params.targetSessionId} not found in orca_workers`,
          ),
          source: params.dispatchMeta.source,
          context: params.dispatchMeta.context,
        },
      };
    }

    const workers = await deps.listWorkersByLead(link.leadSessionId);
    const target = workers.find((worker) => worker.sessionId === params.targetSessionId);
    if (!target) {
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure(
            'SESSION_NOT_FOUND',
            `worker session ${params.targetSessionId} not found`,
          ),
          source: params.dispatchMeta.source,
          context: params.dispatchMeta.context,
        },
      };
    }

    const execution = await dispatchResolvedWorker({
      resolved: { worker: target, link },
      message: params.message,
      mode: 'normal',
      ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
      ...(params.hostContinuation ? { hostContinuation: params.hostContinuation } : {}),
      dispatchMeta: params.dispatchMeta,
      assertCurrent,
      initialTask: true,
      // Creation can queue its first task too; acceptance then lands after this call.
      assertDeliveryCurrent: await deps.captureDeliveryAuthority?.(link.leadSessionId),
    });
    return mapNormalDispatchResult(target, execution);
  }

  type ResolvedWorker = Pick<
    Extract<Awaited<ReturnType<typeof resolveWorkerRef>>, { ok: true }>,
    'worker' | 'link'
  >;

  interface ResolvedWorkerDispatchExecution {
    result: DispatchWorkerMessageResult;
    wasLiveBeforeDispatch: boolean;
    stopResult?: {
      stopOutcome: WorkerInterruptStopOutcome;
      queuePaused: boolean;
    };
  }

  function mapNormalDispatchResult(
    target: OrcaWorkerRecordSnapshot,
    execution: ResolvedWorkerDispatchExecution,
  ): DispatchWorkerTaskResult {
    const { result } = execution;
    if (!result.ok) {
      return { dispatched: false, dispatchOutcome: result.dispatchOutcome };
    }
    if (result.mode === 'queued') {
      return {
        dispatched: false,
        queued: true,
        dispatchOutcome: result.dispatchOutcome as CollabDispatchQueuedOutcome,
        agentKind: target.session.agentKind,
        wakeKind: 'queued',
        targetTitle: result.targetTitle ?? target.session.title,
        targetLastUserSendAt: result.targetLastUserSendAt,
        queuedMessageId: result.clientId,
        ...(result.steerFallbackReason ? { steerFallbackReason: result.steerFallbackReason } : {}),
        ...(deps.getWorkerQueueHeld(target.sessionId) ? { queueHeld: true } : {}),
      };
    }
    return {
      dispatched: true,
      dispatchOutcome: result.dispatchOutcome as CollabDispatchSuccessOutcome,
      agentKind: result.agentKind ?? target.session.agentKind,
      wakeKind:
        result.mode === 'steered'
          ? 'steered'
          : execution.wasLiveBeforeDispatch ? 'already-active' : 'resumed',
      targetTitle: result.targetTitle ?? target.session.title,
      targetLastUserSendAt: result.targetLastUserSendAt,
    };
  }

  /** Shared accepted/rollback/running/auto-bridge lifecycle for normal and interrupt dispatch. */
  async function dispatchResolvedWorker(params: {
    resolved: ResolvedWorker;
    message: string;
    mode: 'normal' | 'interrupt';
    initialTask?: boolean;
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
    hostContinuation?: DispatchWorkerTaskParams['hostContinuation'];
    dispatchMeta: DispatchWorkerTaskParams['dispatchMeta'];
    assertCurrent?: () => Promise<void>;
    /** Rechecked when the target accepts, possibly after the caller's turn is over. */
    assertDeliveryCurrent?: () => Promise<void>;
  }): Promise<ResolvedWorkerDispatchExecution> {
    const { worker: target, link } = params.resolved;
    await reserveWorkerDispatch(target.id);
    try {
      let acceptedSnapshot:
        | {
            previousStatus: OrcaWorkerStatus;
            previousPending: AutoBridgeState | undefined;
            previousManualInterrupt: OrcaManualInterruptSnapshot | null;
            /** 派活会清空上一轮的回报标记；发送失败回滚时必须把用户看过的结论还回去。 */
            previousLatestReport: OrcaStructuredWorkerReport | null;
            /** 派活会作废上一轮排队回报的来源；回滚必须一起还回去，否则改写旧消息会跳过清理。 */
            previousPendingReportSource: string | undefined;
          }
        | undefined;
      let currentPending: AutoBridgeState | undefined;
      let currentProvisional: ProvisionalDispatchState | undefined;
      let stopPromise: ReturnType<OrcaTeamServiceDeps['requestWorkerInterrupt']> | undefined;
      const rollbackAccepted = async (): Promise<void> => {
        if (!acceptedSnapshot) return;
        const snapshot = acceptedSnapshot;
        let settled: ProvisionalDispatchState | undefined;
        let settlement: ProvisionalDispatchSettlement = { outcome: 'committed' };
        try {
          await withWorkerTransition(target.id, async () => {
            // Ownership is decided synchronously before rollback starts. Even if a later DB write
            // rejects, a waiter must wake against the runtime/manual identities already restored.
            const ownsRollback =
              currentPending !== undefined &&
              autoBridge.get(target.sessionId) === currentPending;
            try {
              await rollbackAcceptedDispatchState({
                sessionId: target.sessionId,
                worker: target,
                previousStatus: snapshot.previousStatus,
                previousLatestReport: snapshot.previousLatestReport,
                previousPendingReportSource: snapshot.previousPendingReportSource,
                currentPending,
                previousPending: snapshot.previousPending,
                previousManualInterrupt: snapshot.previousManualInterrupt,
              });
            } finally {
              if (
                currentProvisional &&
                provisionalDispatches.get(target.sessionId) === currentProvisional
              ) {
                if (currentProvisional.previousProvisional && ownsRollback) {
                  provisionalDispatches.set(target.sessionId, currentProvisional.previousProvisional);
                } else {
                  provisionalDispatches.delete(target.sessionId);
                }
                settled = currentProvisional;
                settlement = ownsRollback
                  ? {
                      outcome: 'rolled-back',
                      manualInterrupt: deps.getManualInterrupt(target.sessionId),
                    }
                  : { outcome: 'committed' };
              }
            }
          });
        } finally {
          (settled ?? currentProvisional)?.resolveSettlement(settlement);
          acceptedSnapshot = undefined;
          currentProvisional = undefined;
        }
      };
      const commitAccepted = async (): Promise<void> => {
        let settled: ProvisionalDispatchState | undefined;
        await withWorkerTransition(target.id, async () => {
          if (
            currentProvisional &&
            provisionalDispatches.get(target.sessionId) === currentProvisional
          ) {
            provisionalDispatches.delete(target.sessionId);
            settled = currentProvisional;
          }
        });
        (settled ?? currentProvisional)?.resolveSettlement({ outcome: 'committed' });
        acceptedSnapshot = undefined;
        currentProvisional = undefined;
      };
      const onAccepted = async (): Promise<void> => {
        // Fail closed: without a delivery guard, keep the round check instead of skipping it.
        const assertAcceptedCurrent = params.assertDeliveryCurrent ?? params.assertCurrent;
        try {
          // Acceptance can land after the caller's turn ended (queued item, cold resume).
          await assertAcceptedCurrent?.();
          await withWorkerTransition(target.id, async () => {
            const currentWorkers = await deps.listWorkersByLead(link.leadSessionId);
            const currentWorker = currentWorkers.find((worker) => worker.id === target.id);
            // The store lists only active teams and worker sessions: absence is a real
            // revocation (team ended / worker archived), not a stale turn.
            if (!currentWorker) throw new Error('worker no longer belongs to an active team');
            acceptedSnapshot = {
              previousStatus: currentWorker.status,
              previousPending: autoBridge.get(target.sessionId),
              previousManualInterrupt: deps.getManualInterrupt(target.sessionId),
              previousLatestReport: currentWorker.latestReport ?? null,
              previousPendingReportSource: pendingReportSourceBySession.get(target.sessionId),
            };
            deps.clearManualInterrupt(target.sessionId);
            currentPending = setPending(target.sessionId, {
              workerId: target.id,
              leadSessionId: link.leadSessionId,
            });
            let resolveSettlement!: (settlement: ProvisionalDispatchSettlement) => void;
            const settlement = new Promise<ProvisionalDispatchSettlement>((resolve) => {
              resolveSettlement = resolve;
            });
            currentProvisional = {
              currentPending,
              previousPendingIdentity: acceptedSnapshot.previousPending ?? null,
              previousProvisional: provisionalDispatches.get(target.sessionId),
              previousManualInterrupt: acceptedSnapshot.previousManualInterrupt,
              settlement,
              resolveSettlement,
            };
            provisionalDispatches.set(target.sessionId, currentProvisional);
            await deps.updateWorkerStatus(target.id, 'running');
            await deps.setWorkerLatestReport(target.id, null);
            // 新轮接管面板：上一轮排队回报的来源作废，改写旧消息不再误清新轮投影。
            pendingReportSourceBySession.delete(target.sessionId);
            deps.broadcastOrcaWorkerChanged(link.leadSessionId);
          });
          if (currentPending) await markPendingReady(target.sessionId, currentPending);
          await assertAcceptedCurrent?.();
        } catch (err) {
          try {
            await rollbackAccepted();
          } catch (rollbackErr) {
            deps.log.warn('orca accepted lifecycle rollback failed', {
              workerId: target.id,
              err: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            });
          }
          throw new AcceptedCallbackDispatchCancelled(
            `Orca worker accepted lifecycle failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };

      const wasLiveBeforeDispatch = deps.getLiveSession(target.sessionId) !== null;
      // 轮次在**请求时**取：排队投递可能晚于本轮收口才落地，落地时才读会把它记到下一轮头上。
      const leadRuntime = deps.getLiveSession(link.leadSessionId);
      const dispatchTurnGeneration = leadRuntime?.getTurnGeneration?.() ?? 0;
      let result: DispatchWorkerMessageResult;
      try {
        await params.assertCurrent?.();
        if (params.mode === 'normal') {
          // Runtime liveness is independent from the persisted worker status. After a restart a
          // running/error worker can be dormant too, and must rehydrate through the Worker-specific
          // path so its stored permission mode and Orca vendor options are preserved.
          // A startup continuation lets the queue own the cold start, so admission happens
          // before any runtime state changes. A staged route choice also defers the cold start
          // until delivery so it never wakes the old route.
          if (!params.hostContinuation && !wasLiveBeforeDispatch && !deps.hasPendingAgentSwitch?.(target.sessionId)) {
            await deps.resumeWorkerSession(target, link);
          }
          await params.assertCurrent?.();
          result = await deps.dispatchWorkerMessage({
            targetSessionId: target.sessionId,
            message: params.message,
            workerId: link.workerId,
            ...(params.initialTask ? { initialTask: true } : {}),
            ...(params.delivery ? { delivery: params.delivery } : {}),
            ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
            ...(params.hostContinuation ? { hostContinuation: params.hostContinuation } : {}),
            dispatchMeta: params.dispatchMeta,
            onAccepted,
            onAcceptedRollback: rollbackAccepted,
            onAcceptedCommit: commitAccepted,
          });
        } else {
          result = await deps.reserveWorkerMessage({
            targetSessionId: target.sessionId,
            message: params.message,
            workerId: target.id,
            dispatchMeta: params.dispatchMeta,
            beforeReserve: params.assertCurrent,
            onReserved: () => {
              // The dependency marks the manual interrupt and calls the Session stop API before
              // its first await. Coordinator has not scheduled drain yet, so this can only target
              // the turn being replaced.
              try {
                stopPromise = deps.requestWorkerInterrupt(target.sessionId);
              } catch (err) {
                stopPromise = Promise.reject(err);
              }
              // Reservation can finish asynchronously; observe an early rejection until it is
              // converted to the truthful unconfirmed result below.
              return stopPromise.then(() => undefined, () => undefined);
            },
            onAccepted,
            onAcceptedRollback: rollbackAccepted,
            onAcceptedCommit: commitAccepted,
          });
        }
      } catch (err) {
        await rollbackAccepted();
        return {
          result: {
            ok: false,
            dispatchOutcome: dispatchFailureFromThrown(err, params.dispatchMeta),
          },
          wasLiveBeforeDispatch,
        };
      }

      if (!result.ok) {
        if (!(result.dispatchOutcome.kind === 'host-send' && result.dispatchOutcome.code === 'DELIVERY_UNKNOWN')) {
          await rollbackAccepted();
        }
        return { result, wasLiveBeforeDispatch };
      }
      // 派发凭据只认宿主这次成功落地的投递，供 Lead 收口时的主张对账使用。
      const workerLabel = target.label ?? target.role ?? target.id;
      const delivery = result.mode === 'queued' ? 'queued' : 'direct';
      noteLeadDispatchFact(link.leadSessionId, {
        dispatchId: result.clientId,
        turnGeneration: dispatchTurnGeneration,
        workerId: target.id,
        workerLabel,
        delivery,
        ...(delivery === 'queued' ? { queuedMessageId: result.clientId } : {}),
        ...(leadRuntime ? { instanceToken: sessionInstanceToken(leadRuntime) } : {}),
        at: Date.now(),
      });
      if (result.mode === 'dispatched') {
        // The dependency result is the direct vendor-dispatch settlement. Keep this idempotent
        // fallback even though the dispatcher also reports commit through the callback.
        await commitAccepted();
      }
      if (params.mode === 'normal') return { result, wasLiveBeforeDispatch };

      let stopResult: ResolvedWorkerDispatchExecution['stopResult'];
      try {
        stopResult = stopPromise
          ? await stopPromise
          : {
              stopOutcome: 'unconfirmed',
              queuePaused: deps.getWorkerQueuePaused(target.sessionId),
            };
      } catch (err) {
        deps.log.warn('orca lead interrupt stop request could not be confirmed', {
          workerId: target.id,
          workerSessionId: target.sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
        stopResult = {
          stopOutcome: 'unconfirmed',
          queuePaused: deps.getWorkerQueuePaused(target.sessionId),
        };
      }
      return { result, wasLiveBeforeDispatch, stopResult };
    } finally {
      await releaseWorkerDispatch(target.id);
    }
  }

  /**
   * 漏报的 Worker：结束回合没有交结构化回报时记一笔，下一次派单开头点一次。
   * 不强制（模型侧强制不住），只让遗漏在发生地可见——它是偶发而非惯例。
   */
  const unreportedRounds = new Map<string, number>();

  function noteUnreportedRound(workerSessionId: string): void {
    unreportedRounds.set(workerSessionId, (unreportedRounds.get(workerSessionId) ?? 0) + 1);
  }

  function takeUnreportedReminder(workerSessionId: string): string | undefined {
    const missed = unreportedRounds.get(workerSessionId);
    if (!missed) return undefined;
    unreportedRounds.delete(workerSessionId);
    return `[Orca host] 你上一轮结束时没有调用 send_to_lead(report)，系统直接把你说的话转发给了 Lead，`
      + `并把这条投递标成「未带状态」。结束一轮时请用 send_to_lead 的 report 声明状态（${missed} 次未报）。`;
  }

  async function sendToWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
  }, assertCurrent?: () => Promise<void>): Promise<SendToWorkerResult> {
    return dispatchToWorker({ ...params, mode: 'normal' }, assertCurrent) as Promise<SendToWorkerResult>;
  }

  async function interruptWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
  }): Promise<InterruptWorkerResult> {
    return dispatchToWorker({ ...params, mode: 'interrupt' }) as Promise<InterruptWorkerResult>;
  }

  /** Both public tools enter this private ownership/dispatch boundary with an explicit mode. */
  async function dispatchToWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    mode: 'normal' | 'interrupt';
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
  }, captured?: () => Promise<void>): Promise<SendToWorkerResult | InterruptWorkerResult> {
    const unreported = takeUnreportedReminder(params.targetSessionId);
    if (unreported) params = { ...params, message: `${unreported}\n\n${params.message}` };
    // interrupt 预留路径只支持纯文本; 内部误传图片宁拒勿静默丢。
    if (params.mode === 'interrupt' && params.imagePaths?.length) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: 'image attachments are not supported for interrupt_worker',
      };
    }
    const assertCurrent = captured ?? await deps.captureControlAuthority?.(params.callerLeadSessionId);
    // A queued item is accepted only when the worker drains it, which can be long after this
    // turn ended: that callback must use the delivery guard instead.
    const assertDeliveryCurrent = await deps.captureDeliveryAuthority?.(params.callerLeadSessionId);
    const resolved = await resolveWorkerRef(params.callerLeadSessionId, params.targetSessionId);
    if (!resolved.ok) {
      return {
        ok: false,
        errorCode: resolved.errorCode,
        message:
          resolved.errorCode === 'NOT_FOUND'
            ? `worker session ${params.targetSessionId} not found`
            : resolved.message,
      };
    }
    // 派发前记下已有的异常终止回报：只撤这些。派发之后才进队列的属于新一轮，必须照常送达。
    const staleFailureNotices = resolved.worker.status === 'error'
      ? await listQueuedFailureNotices(params.callerLeadSessionId, resolved.worker.sessionId).catch(() => [])
      : [];
    const supersededNotices = async (): Promise<{ supersededFailureNotices?: WithdrawnFailureNotice[] }> => {
      if (staleFailureNotices.length === 0) return {};
      const withdrawn = await withdrawQueuedFailureNotices(
        params.callerLeadSessionId, resolved.worker.sessionId, staleFailureNotices,
      );
      return withdrawn.length > 0 ? { supersededFailureNotices: withdrawn } : {};
    };
    const execution = await dispatchResolvedWorker({
      resolved,
      message: params.message,
      mode: params.mode,
      ...(params.delivery ? { delivery: params.delivery } : {}),
      ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
      assertCurrent,
      assertDeliveryCurrent,
      dispatchMeta: {
        source: 'maker-ipc/collab',
        context:
          params.mode === 'normal'
            ? `send_to_worker/${resolved.worker.sessionId}/dispatch-worker-message`
            : `interrupt_worker/${resolved.worker.sessionId}/reserve-next-input`,
      },
    });
    if (params.mode === 'interrupt') {
      if (!execution.result.ok) {
        return sendToWorkerFailureFromDispatchOutcome(execution.result.dispatchOutcome);
      }
      return {
        ok: true,
        agentKind: resolved.worker.session.agentKind,
        queuedMessageId: execution.result.clientId,
        stopOutcome: execution.stopResult?.stopOutcome ?? 'unconfirmed',
        queuePaused:
          execution.stopResult?.queuePaused ??
          deps.getWorkerQueuePaused(resolved.worker.sessionId),
        ...(await supersededNotices()),
      };
    }
    const dispatchResult = mapNormalDispatchResult(resolved.worker, execution);
    if (!dispatchResult.dispatched && dispatchResult.queued !== true) {
      return sendToWorkerFailureFromDispatchOutcome(dispatchResult.dispatchOutcome);
    }

    return {
      ok: true,
      agentKind: dispatchResult.agentKind,
      wakeKind: dispatchResult.wakeKind,
      targetTitle: dispatchResult.targetTitle,
      targetLastUserSendAt: dispatchResult.targetLastUserSendAt,
      ...(dispatchResult.queued === true
        ? {
            queuedMessageId: dispatchResult.queuedMessageId,
            ...(dispatchResult.steerFallbackReason
              ? { steerFallbackReason: dispatchResult.steerFallbackReason }
              : {}),
            ...(dispatchResult.queueHeld ? { queueHeld: true } : {}),
          }
        : {}),
      ...(await supersededNotices()),
    };
  }

  async function idleWorker(
    params: { callerLeadSessionId: string; workerId: string; expectedStatus?: 'done' },
    /**
     * (#3153) 内部参数,不走 IPC 边界:terminal 边界的补收口重试必须带
     * deferredRetry=true——重试再被 active-turn / send 锁守卫拒绝时**不得重新登记**,
     * 否则 fire-once 契约被打破,且该 terminal 边界之后未必还有下一个 terminal
     * 事件来消费,worker 会带着悬置登记卡回 done(正是本机制要修的状态)。
     */
    opts?: { deferredRetry?: boolean; assertCurrent?: () => Promise<void>; assertDeliveryCurrent?: () => Promise<void> },
  ): Promise<OrcaOkResult> {
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    if (!found.ok) return workerRefFailureForControl(params.workerId, found);

    const performIdle = async (
      current: Extract<Awaited<ReturnType<typeof resolveWorkerRef>>, { ok: true }>,
    ): Promise<OrcaOkResult> => {
      const { link, worker } = current;
      await opts?.assertCurrent?.();
      if (params.expectedStatus && worker.status !== params.expectedStatus) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} is ${worker.status}, expected ${params.expectedStatus}`,
        };
      }
      if (worker.status === 'idle') {
        return {
          ok: false,
          errorCode: 'ALREADY_IDLE',
          message: `worker ${params.workerId} is already idle`,
        };
      }
      if (params.expectedStatus && deps.getLiveSession(worker.sessionId)?.isTurnRunning()) {
        // 回报 settle 先落库、worker 自己的 turn 还在收尾:登记后由 terminal 边界重试(#3153)。
        // terminal 重试自身被拒时不登记(见 idleWorker 的 opts 注释)。
        if (params.expectedStatus === 'done' && !opts?.deferredRetry) {
          // The retry runs at a later terminal boundary: keep the delivery guard, not the turn's.
          deferDoneAcknowledgement(worker.id, await captureDeferredAuthority(params.callerLeadSessionId, opts));
        }
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has an active turn`,
        };
      }
      if (params.expectedStatus && deps.hasSendToSessionLock(worker.sessionId)) {
        if (params.expectedStatus === 'done' && !opts?.deferredRetry) {
          deferDoneAcknowledgement(worker.id, await captureDeferredAuthority(params.callerLeadSessionId, opts));
        }
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has a send in progress`,
        };
      }
      if (params.expectedStatus && (await deps.hasPendingWorkerInput(worker.sessionId))) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has queued input`,
        };
      }

      await opts?.assertCurrent?.();
      const didIdle = params.expectedStatus
        ? await deps.markWorkerIdleIfStatus(worker.id, params.expectedStatus)
        : (await deps.markWorkerIdle(worker.id), true);
      if (!didIdle) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} is no longer ${params.expectedStatus}`,
        };
      }
      const rollbackDoneAcknowledgement = async (): Promise<void> => {
        await deps.restoreWorkerDoneIfIdle(worker.id);
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      };
      const assertAfterIdle = async () => {
        try { await opts?.assertCurrent?.(); }
        catch (err) {
          if (params.expectedStatus) await rollbackDoneAcknowledgement();
          throw err;
        }
      };
      // Queue state can change while the DB CAS awaits I/O. Preserve newly queued
      // follow-ups before close, then use Session.closeIfIdle for atomic send/close ordering.
      if (params.expectedStatus && (await deps.hasPendingWorkerInput(worker.sessionId))) {
        await rollbackDoneAcknowledgement();
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has queued input`,
        };
      }
      if (params.expectedStatus) {
        await assertAfterIdle();
        const didClose = await closeWorkerSessionIfIdleBestEffort(worker.sessionId, 'idleWorker', false, assertAfterIdle);
        if (!didClose) {
          // A normal refusal also crosses an asynchronous boundary (including
          // remote lookup). Do not renew an expired request into a deferred retry.
          await assertAfterIdle();
          await rollbackDoneAcknowledgement();
          if (params.expectedStatus === 'done' && !opts?.deferredRetry) {
            await opts?.assertCurrent?.();
            const authority = await captureDeferredAuthority(params.callerLeadSessionId, opts);
            await opts?.assertCurrent?.();
            deferDoneAcknowledgement(worker.id, authority);
          }
          return {
            ok: false,
            errorCode: 'WORKER_STATE_CHANGED',
            message: `worker ${params.workerId} has an active turn`,
          };
        }
      }
      // 显式 idle 会释放 runtime；先取消未落地的后台预热，避免释放后被重新拉起。
      deps.cancelWorkerResume?.(worker.sessionId);
      await assertAfterIdle();
      clearRuntimeState(worker.sessionId);
      if (!params.expectedStatus) {
        await closeWorkerSessionBestEffort(worker.sessionId, 'idleWorker', opts?.assertCurrent);
      }
      deferredDoneAcknowledgements.delete(worker.id);
      deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      return { ok: true, workerId: worker.id };
    };

    if (!params.expectedStatus) return performIdle(found);

    return withWorkerTransition(found.worker.id, async () => {
      if ((activeWorkerDispatches.get(found.worker.id) ?? 0) > 0) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has a dispatch in progress`,
        };
      }
      const current = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
      if (!current.ok) return workerRefFailureForControl(params.workerId, current);
      return performIdle(current);
    });
  }

  async function archiveWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    onlyIfIdle?: boolean;
    beforeArchive?: () => Promise<void>;
  }): Promise<OrcaOkResult> {
    const perform = async (): Promise<OrcaOkResult> => {
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    if (!found.ok) return workerRefFailureForControl(params.workerId, found);
    const { link, worker } = found;

    const archive = async (): Promise<OrcaOkResult> => {
    await params.beforeArchive?.();
    if (params.onlyIfIdle) {
      if ((activeWorkerDispatches.get(worker.id) ?? 0)>0 || await deps.hasPendingWorkerInput(worker.sessionId) || !await closeWorkerSessionIfIdleBestEffort(worker.sessionId,'releaseWorker',true,params.beforeArchive,{ intent: 'explicit-release' })) return {ok:false,errorCode:'WORKER_STATE_CHANGED',message:'Worker has active or queued input'};
      if (await deps.hasPendingWorkerInput(worker.sessionId)) return {ok:false,errorCode:'WORKER_STATE_CHANGED',message:'Worker has queued input'};
    }
    await params.beforeArchive?.();
    clearRuntimeState(worker.sessionId);
    deps.forgetWorkerSession?.(worker.sessionId);
    deferredDoneAcknowledgements.delete(worker.id);
    // 归档会释放 runtime；先取消未落地的后台预热，避免归档后被重新拉起（review P1）。
    deps.cancelWorkerResume?.(worker.sessionId);
    await params.beforeArchive?.();
    await closeWorkerSessionBestEffort(worker.sessionId, 'archiveWorker', params.beforeArchive);
    await params.beforeArchive?.();
    await deps.archiveWorkerSession(worker.sessionId, params.beforeArchive);
    await params.beforeArchive?.();
    await deps.updateWorkerStatus(worker.id, 'done');
    deps.broadcastOrcaWorkerChanged(link.leadSessionId);
    const withdrawn = await withdrawQueuedFailureNotices(link.leadSessionId, worker.sessionId);
    return {
      ok: true,
      workerId: worker.id,
      ...(withdrawn.length > 0 ? { withdrawnFailureNotices: withdrawn.length } : {}),
    };
    };
    // Never wait for a send while holding the Worker transition: send acceptance
    // also needs this transition. Check and reserve synchronously (no await).
    if (params.onlyIfIdle && deps.hasSendToSessionLock(worker.sessionId)) return {ok:false,errorCode:'WORKER_STATE_CHANGED',message:'Worker has a send in progress'};
    return params.onlyIfIdle ? deps.withSessionSendLock(worker.sessionId, archive) : archive();
    };
    return params.onlyIfIdle ? withWorkerTransition(params.workerId,perform) : perform();
  }

  async function resolveWorkerSession(params: { callerLeadSessionId: string; workerId: string }) {
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    if (found.ok) return { ok: true as const, workerId: found.worker.id, sessionId: found.worker.sessionId };
    return found.errorCode === 'NOT_FOUND'
      ? { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: `worker ${params.workerId} not found` }
      : { ok: false as const, errorCode: 'INTERNAL' as const, message: found.message };
  }

  async function updateWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    role?: string;
    label?: string;
  }): Promise<UpdateWorkerResult> {
    const initial = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    if (!initial.ok) {
      if (initial.errorCode === 'NOT_FOUND') {
        return { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${params.workerId} not found` };
      }
      return { ok: false, errorCode: 'INTERNAL', message: initial.message };
    }
    // 用解析出的 worker.id 串行化：worker_id / session_id 两种 ref 都落到同一把锁。
    // 读-改-写整体在锁内，后到者重新读到前一次的结果，部分字段更新不会互相覆盖。
    return withWorkerIdentityUpdate(initial.worker.id, async () => {
      const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
      if (!found.ok) {
        if (found.errorCode === 'NOT_FOUND') {
          return { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: `worker ${params.workerId} not found` };
        }
        return { ok: false as const, errorCode: 'INTERNAL' as const, message: found.message };
      }
      const { link, worker } = found;
      if (params.role === undefined && params.label === undefined) {
        return { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: 'role or label required' };
      }

      let role = worker.role;
      if (params.role !== undefined) {
        const normalized = normalizeOrcaWorkerRole(params.role);
        if (!normalized.ok) return { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: normalized.message };
        role = normalized.value;
      }
      let label = worker.label;
      if (params.label !== undefined) {
        const normalized = normalizeOrcaWorkerLabel(params.label);
        if (!normalized.ok) return { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: normalized.message };
        label = normalized.value;
      }

      // 幂等：值没变时不写库、不广播（MCP 重试与 UI 重复提交都落到这里）。
      if (role === worker.role && label === worker.label) {
        return { ok: true as const, workerId: worker.id, role, label };
      }

      const updated = await deps.updateWorkerIdentity({
        workerId: worker.id,
        role,
        label,
        previousRole: worker.role,
        previousLabel: worker.label,
      });
      if (!updated.ok) {
        if (updated.errorCode === 'DUPLICATE_LABEL') {
          return {
            ok: false as const,
            errorCode: 'DUPLICATE_LABEL' as const,
            message: `label "${label}" already used in this team`,
          };
        }
        return { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: `worker ${params.workerId} not found` };
      }
      deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      return { ok: true as const, workerId: worker.id, role, label };
    });
  }

  async function withWorkerIdentityUpdate<T>(
    workerId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = workerIdentityTails.get(workerId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    workerIdentityTails.set(workerId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (workerIdentityTails.get(workerId) === current) {
        workerIdentityTails.delete(workerId);
      }
    }
  }

  /** 排队消息 source 判定:worker 队列里 orca 条目只可能来自其 lead(通信拓扑为 Lead↔Worker)。 */
  function queuedMessageSource(
    item: AgentInputQueuedMessage,
  ): WorkerQueuedMessageSnapshot['source'] {
    if (item.origin?.kind === 'orca') return 'lead';
    if (item.origin?.kind === 'scheduler') return 'scheduler';
    return 'user';
  }

  /**
   * 队列目标:给了 workerRef 就是该 worker 的队列;省略时是调用方自己的队列
   * (Lead 忙时 Worker 回报排在这里)。自身队列只开放协同(orca)条目。
   */
  async function resolveQueueTarget(
    callerLeadSessionId: string,
    workerRef: string | undefined,
  ): Promise<
    | { ok: true; sessionId: string; worker: OrcaWorkerRecordSnapshot | null }
    | { ok: false; errorCode: 'WORKER_NOT_FOUND' | 'INTERNAL'; message: string }
  > {
    if (workerRef === undefined) return { ok: true, sessionId: callerLeadSessionId, worker: null };
    const found = await resolveWorkerRef(callerLeadSessionId, workerRef);
    if (found.ok) return { ok: true, sessionId: found.worker.sessionId, worker: found.worker };
    return found.errorCode === 'NOT_FOUND'
      ? { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${workerRef} not found` }
      : { ok: false, errorCode: 'INTERNAL', message: found.message };
  }

  function authorizeOrcaQueueItem(
    entry: AgentInputQueuedMessage,
    queuedMessageId: string,
    ownQueue: boolean,
  ): { ok: true } | { ok: false; message: string } {
    if (entry.origin?.kind === 'orca') return { ok: true };
    return {
      ok: false,
      message: ownQueue
        ? `queued message ${queuedMessageId} is not a collaboration message; user/scheduler queued messages cannot be changed`
        : `queued message ${queuedMessageId} was not sent by the lead; user/scheduler queued messages cannot be modified`,
    };
  }

  async function listWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }): Promise<ListWorkerQueuedMessagesResult> {
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    if (!target.ok) return target;
    const snapshot = await deps.getSessionQueueSnapshot(target.sessionId);
    if ('errorCode' in snapshot) return snapshot;
    const messages = (
      snapshot.inspectionMessages ??
      snapshot.pendingQueue.map((item, index): WorkerQueuedMessageSnapshot => {
        const source = queuedMessageSource(item);
        // lead 条目回原始正文(displayText 缺失时回退带派发头的 text,可读性够诊断用);
        // 用户 / scheduler 条目回排队正文 —— 内容全可见,可操作性仍由 NOT_LEAD_MESSAGE 把关。
        const content =
          item.origin?.kind === 'orca' ? (item.origin.displayText ?? item.text) : item.text;
        return {
          queuedMessageId: item.clientId,
          position: index,
          source,
          content,
          consuming: snapshot.consumingClientIds.includes(item.clientId),
          held: item.held === true,
        };
      })
    ).map((entry) =>
      // 自身队列里的协同条目来自对端(Lead 收到的是 Worker 回报),不是 lead 自己发的。
      target.worker === null && entry.source === 'lead' ? { ...entry, source: 'worker' as const } : entry,
    );
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      workerSessionId: target.sessionId,
      status: target.worker?.status ?? 'lead',
      isWorking: snapshot.isWorking,
      willQueue: snapshot.willQueue,
      queuePaused: snapshot.queuePaused,
      queueHeld: snapshot.queueHeld ?? snapshot.pendingQueue.some((item) => item.held === true),
      messages,
    };
  }

  async function steerWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }): Promise<SteerWorkerQueuedMessageResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    if (!target.ok) return target;
    const ownQueue = target.worker === null;
    const controlled = await queueControl.steer({
      beforeMutation: assertCurrent,
      sessionId: target.sessionId,
      queuedMessageId: params.queuedMessageId,
      authorize: (entry) => authorizeOrcaQueueItem(entry, params.queuedMessageId, ownQueue),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, ownQueue);
    deps.log.info('orca queued message steer requested', {
      targetSessionId: target.sessionId,
      ownQueue,
      queuedMessageId: params.queuedMessageId,
      delivery: controlled.delivery,
    });
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      queuedMessageId: params.queuedMessageId,
      delivery: controlled.delivery,
      ...(controlled.delivery === 'queued' ? { reason: controlled.reason } : {}),
    };
  }

  async function moveWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
    position: number;
  }): Promise<MoveWorkerQueuedMessageResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    if (!target.ok) return target;
    const ownQueue = target.worker === null;
    const controlled = await queueControl.move({
      beforeMutation: assertCurrent,
      sessionId: target.sessionId,
      queuedMessageId: params.queuedMessageId,
      position: params.position,
      authorize: (entry) => authorizeOrcaQueueItem(entry, params.queuedMessageId, ownQueue),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, ownQueue);
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      queuedMessageId: params.queuedMessageId,
      position: controlled.position,
    };
  }

  async function holdWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }): Promise<HoldWorkerQueuedMessageResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    if (!target.ok) return target;
    const ownQueue = target.worker === null;
    const controlled = await queueControl.hold({
      beforeMutation: assertCurrent,
      sessionId: target.sessionId,
      queuedMessageId: params.queuedMessageId,
      authorize: (entry) => authorizeOrcaQueueItem(entry, params.queuedMessageId, ownQueue),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, ownQueue);
    deps.log.info('orca queue stop point set', {
      targetSessionId: target.sessionId,
      ownQueue,
      queuedMessageId: params.queuedMessageId,
    });
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      queuedMessageId: params.queuedMessageId,
    };
  }

  /** 只能解自己的队列:worker 队列上的停点是用户按下去的手,由用户自己抬。 */
  async function releaseOwnQueueHold(params: {
    callerLeadSessionId: string;
  }): Promise<{ ok: true; released: true } | WorkerQueuedMessageFailure> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const controlled = await queueControl.releaseHold({
      beforeMutation: assertCurrent,
      sessionId: params.callerLeadSessionId,
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, true);
    return { ok: true, released: true };
  }

  async function updateWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
    message: string;
  }): Promise<WorkerQueuedMessageControlResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerRef);
    if (!found.ok) {
      return found.errorCode === 'NOT_FOUND'
        ? {
            ok: false,
            errorCode: 'WORKER_NOT_FOUND',
            message: `worker ${params.workerRef} not found`,
          }
        : { ok: false, errorCode: 'INTERNAL', message: found.message };
    }
    const controlled = await queueControl.update({
      beforeMutation: assertCurrent,
      sessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
      message: params.message,
      authorize: (entry) =>
        entry.origin?.kind === 'orca'
          ? { ok: true }
          : {
              ok: false,
              message: `queued message ${params.queuedMessageId} was not sent by the lead; user/scheduler queued messages cannot be modified`,
            },
      rebuild: (entry, message) => rebuildQueuedOrcaLeadMessage(entry, message, found.worker.id),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled);
    deps.log.info('orca lead updated queued worker message', {
      workerId: found.worker.id,
      workerSessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
    });
    return { ok: true, workerId: found.worker.id, queuedMessageId: params.queuedMessageId };
  }

  async function cancelWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
  }): Promise<WorkerQueuedMessageControlResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerRef);
    if (!found.ok) {
      return found.errorCode === 'NOT_FOUND'
        ? {
            ok: false,
            errorCode: 'WORKER_NOT_FOUND',
            message: `worker ${params.workerRef} not found`,
          }
        : { ok: false, errorCode: 'INTERNAL', message: found.message };
    }
    // coordinator.remove 仍负责 discard settle；公共 service 只统一定位、授权与竞态分类。
    const controlled = await queueControl.cancel({
      beforeMutation: assertCurrent,
      sessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
      authorize: (entry) =>
        entry.origin?.kind === 'orca'
          ? { ok: true }
          : {
              ok: false,
              message: `queued message ${params.queuedMessageId} was not sent by the lead; user/scheduler queued messages cannot be modified`,
            },
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled);
    dropLeadDispatchFact(params.callerLeadSessionId, params.queuedMessageId);
    deps.log.info('orca lead cancelled queued worker message', {
      workerId: found.worker.id,
      workerSessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
    });
    return { ok: true, workerId: found.worker.id, queuedMessageId: params.queuedMessageId };
  }

  async function mergeWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageIds: string[];
    message: string;
  }): Promise<MergeWorkerQueuedMessagesResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerRef);
    if (!found.ok) {
      return found.errorCode === 'NOT_FOUND'
        ? {
            ok: false,
            errorCode: 'WORKER_NOT_FOUND',
            message: `worker ${params.workerRef} not found`,
          }
        : { ok: false, errorCode: 'INTERNAL', message: found.message };
    }
    if (
      params.queuedMessageIds.length < 2 ||
      new Set(params.queuedMessageIds).size !== params.queuedMessageIds.length ||
      params.message.trim().length === 0
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message:
          'queued_message_ids must contain at least two unique ids and message must not be empty',
      };
    }

    // Ensure restoration completes before the synchronous coordinator-side
    // re-read. The builder performs ownership validation inside the same
    // no-await critical section as the one-shot queue replacement.
    const restored = await deps.ensureWorkerQueueRestored(found.worker.sessionId);
    if (typeof restored !== 'boolean') return restored;
    if (!restored) {
      return {
        ok: false,
        errorCode: 'INTERNAL',
        message: 'worker queue could not be restored; no messages were changed',
      };
    }
    // 区间含停点时整次拒绝:合并后停点归属歧义,由 Lead 先处理停点。
    const beforeMerge = await deps.getSessionQueueSnapshot(found.worker.sessionId);
    if ('errorCode' in beforeMerge) return beforeMerge;
    if (
      beforeMerge.pendingQueue.some(
        (item) => item.held === true && params.queuedMessageIds.includes(item.clientId),
      )
    ) {
      const current = await listWorkerQueuedMessages({
        callerLeadSessionId: params.callerLeadSessionId,
        workerRef: params.workerRef,
      });
      return {
        ok: false,
        errorCode: 'QUEUE_HAS_HELD',
        message: 'one of the messages to merge is the queue stop point; resume it before merging',
        messages: current.ok ? current.messages : [],
      };
    }
    await assertCurrent?.();
    const merged = deps.mergeQueuedMessages(
      found.worker.sessionId,
      params.queuedMessageIds,
      (targets) => {
        if (
          targets.some((item) => item.origin?.kind !== 'orca' || item.origin.senderLabel !== 'Lead')
        )
          return null;
        // 异步权限复核期间用户可能刚拍下停点:在同一个无 await 临界区里按最新
        // 条目再查一次,否则合并会把拦住队列的停点删掉并当场发出去。
        if (targets.some((item) => item.held === true)) return null;
        // 合并后条目代表全部被合并消息: 其余条目的图片按队列顺序并入保留条目,
        // 避免"只改文本"语义静默丢图。
        const survivor = targets[0]!;
        const mergedFiles = [
          ...(survivor.files ?? []),
          ...targets.slice(1).flatMap((item) => item.files ?? []),
        ];
        return rebuildQueuedOrcaLeadMessage(
          mergedFiles.length > 0 ? { ...survivor, files: mergedFiles } : survivor,
          params.message,
          found.worker.id,
        );
      },
    );
    const latest = await listWorkerQueuedMessages({
      callerLeadSessionId: params.callerLeadSessionId,
      workerRef: params.workerRef,
    });
    const messages = latest.ok ? latest.messages : [];
    if (!merged) {
      return {
        ok: false,
        errorCode: 'QUEUE_CHANGED',
        message:
          'worker queue changed before the messages could be merged; inspect the latest queue and retry',
        messages,
      };
    }
    // 合并没有把这几条消息投递出去：它们作为独立凭据已经不成立，留着只会让账本比
    // 真实派发多，核对随之偏放行。合并后的那条代表全部（survivor=targets[0]），
    // 所以只扣被并掉的其余几条。
    for (const id of params.queuedMessageIds.slice(1)) {
      dropLeadDispatchFact(params.callerLeadSessionId, id);
    }
    deps.log.info('orca lead merged queued worker messages', {
      workerId: found.worker.id,
      workerSessionId: found.worker.sessionId,
      survivorQueuedMessageId: params.queuedMessageIds[0],
      mergedCount: params.queuedMessageIds.length,
    });
    return {
      ok: true,
      workerId: found.worker.id,
      queuedMessageId: params.queuedMessageIds[0]!,
      messages,
    };
  }

  function mapWorkerQueueControlFailure(
    failure: {
      ok: false;
      errorCode: string;
      message: string;
    },
    ownQueue = false,
  ): WorkerQueuedMessageFailure {
    return {
      ok: false,
      errorCode:
        failure.errorCode === 'NOT_AUTHORIZED'
          ? ownQueue ? 'NOT_ORCA_MESSAGE' : 'NOT_LEAD_MESSAGE'
          : (failure.errorCode as WorkerQueuedMessageFailureCode),
      message: failure.message,
    };
  }

  async function closeWorkerSessionBestEffort(sessionId: string, owner: string, assertCurrent?: () => Promise<void>): Promise<void> {
    let authorityRejected = false;
    const beforeClose = assertCurrent ? async () => {
      try { await assertCurrent(); }
      catch (err) { authorityRejected = true; throw err; }
    } : undefined;
    try {
      if (owner === 'archiveWorker') await deps.closeWorkerSession(sessionId, beforeClose, 'archive');
      else if (beforeClose) await deps.closeWorkerSession(sessionId, beforeClose);
      else await deps.closeWorkerSession(sessionId);
    } catch (err) {
      if (authorityRejected) throw err;
      deps.log.warn(`${owner}: close worker session failed`, {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function closeWorkerSessionIfIdleBestEffort(
    sessionId: string,
    owner: string,
    sendLockHeld = false,
    beforeClose?: () => Promise<void>,
    options?: { intent: 'explicit-release' },
  ): Promise<boolean> {
    let authorityRejected = false;
    const assertCloseAuthority = async () => {
      try { await beforeClose?.(); }
      catch (err) { authorityRejected = true; throw err; }
    };
    try {
      const runtime = deps.getLiveSession(sessionId);
      const generation = runtime?.getTurnGeneration?.();
      // Native work may outlive the foreground turn without appearing in the
      // task snapshot. A failed probe is caught below and leaves the runtime alive.
      if (runtime?.hasLiveBackgroundWork) {
        const busy = await runtime.hasLiveBackgroundWork();
        const queued = !busy && await deps.hasPendingWorkerInput(sessionId);
        await assertCloseAuthority();
        if (busy || queued) return false;
        if (deps.getLiveSession(sessionId) !== runtime
          || runtime.getTurnGeneration?.() !== generation) return false;
      }
      const didClose = await (options
        ? deps.closeWorkerSessionIfIdle(sessionId, sendLockHeld, options)
        : sendLockHeld ? deps.closeWorkerSessionIfIdle(sessionId, true) : deps.closeWorkerSessionIfIdle(sessionId));
      // A normal refusal can also outlive the caller's authority, even when
      // the runtime has no native background probe (remote worker shims).
      await assertCloseAuthority();
      return didClose;
    } catch (err) {
      if (authorityRejected) throw err;
      // A failed provider probe/close is retryable only while the caller's
      // authority still holds; otherwise it must not acquire a new retry guard.
      await assertCloseAuthority();
      deps.log.warn(`${owner}: close idle worker session failed`, {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }


const captureWorkerReportImpl = (
  sessionId: string,
  settleObligation: boolean,
  expectedTurn?: { turnGeneration?: number; runtime?: unknown },
): ((accepted: boolean, receipt?: WorkerReportReceipt) => Promise<void>) => {
  if (turnIdentityIsStale(sessionId, expectedTurn)) {
    // 回合已在入口与落地之间推进：这份回执属于旧回合，投影/映射/结算一概不落。
    return async () => {};
  }
    const state = autoBridge.get(sessionId);
    // Direct user turns have no Lead obligation. In particular, a late callback must
    // not look up and settle a new assignment that did not exist at capture time.
    if (!state) {
      // 直连轮也有结构化结论：保存并映射自己的结论，但不结算 Lead 的欠回报；
      // 回调执行时若已有新派活认领该会话，本轮归属检查照旧放弃写入。
      // 归属在回执创建时冻结：停止旧轮再发新消息会换运行实例并递增轮次代号，
      // 迟到回执必须仍归属创建时的那一轮，不能靠回执返回后的现场重读。
      const liveSession = deps.getLiveSession(sessionId);
      const turnGeneration = liveSession?.getTurnGeneration?.();
      return async (accepted, receipt) => {
        const report = accepted ? receipt?.report : undefined;
        if (!report || report.state === 'progress') return;
        const link = await deps.getWorkerLinkBySessionId(sessionId);
        if (!link) return;
        await withWorkerTransition(link.workerId, async () => {
          // capture 后有新派活认领该会话：本轮归属检查照旧放弃写入。
          if (autoBridge.get(sessionId)) return;
          // 新直连轮换实例或递增代号：旧回执不得写进新轮。
          const currentLive = deps.getLiveSession(sessionId);
          if (currentLive !== liveSession) return;
          if ((currentLive?.getTurnGeneration?.() ?? undefined) !== turnGeneration) return;
          const entry = directTurnOutcomes.get(sessionId);
          const sameTurn = Boolean(entry) && entry!.turnGeneration === turnGeneration;
          const status = sameTurn ? entry!.terminalStatus : undefined;
          if (entry && !sameTurn) directTurnOutcomes.delete(sessionId);
          // 入队来源与投影同登记，队列改写/撤回才能复核这份投影（与派活路径同款）。
          recordPendingReportSource(sessionId, receipt?.queuedMessageId);
          // 入账而不是覆盖：同一轮里先到的真实终态不能被后来的结论挤掉。
          const ledger: WorkerTurnLedger & { turnGeneration?: number } = {
            ...(sameTurn ? entry : undefined),
            turnGeneration,
            structuredReport: report,
          };
          directTurnOutcomes.set(sessionId, ledger);
          if (status) {
            // 终态先到：按真实终态映射（error 终态不得被 ready 预写洗成 done）。
            // 账不删：它是同轮迟到 progress 的栅栏，随轮存活到下一轮开始。
            ledger.appliedReport = report;
            await applyReportOutcome(link.workerId, link.leadSessionId, report, status);
            return;
          }
          // turn 未终：结论先落库保证可见；状态映射等真实终态，避免 ready 预写成 done。
          await deps.setWorkerLatestReport(link.workerId, report);
        });
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      };
    }
    const runtime = deps.getLiveSession(sessionId);
    const generation = runtime?.getTurnGeneration?.();
    if (state.productTerminal && (
      state.productTerminal.runtime !== runtime
      || state.productTerminal.turnGeneration !== generation
    )) return async () => {};
    // Capture before delivery: an already-started final report may be accepted
    // after terminal capture or B's start and still belongs to A.
    let release!: () => void;
    const settled = new Promise<void>(resolve => { release = resolve; });
    state.reportsInFlight.add(settled);
    let finished = false;
    return async (accepted, receipt) => {
      if (finished) return;
      finished = true;
      // 散文直发也算覆盖（#9594 邻近的刻意语义）：Lead 已拿到更新的回复内容，
      // 旧排队回报不再需要改写保护。
      if (accepted && receipt?.delivered) state.deliveredReports += 1;
      else if (accepted && receipt?.queuedMessageId) state.queuedReportIds.add(receipt.queuedMessageId);
      // progress 只是内部进度：记最新状态但不结算欠回报，也不阻断本轮 Auto-bridge。
      // 未带 report 的旧自由文本回报照旧结算。
      const report = accepted ? receipt?.report : undefined;
      const settlesReport = report === undefined || report.state !== 'progress';
      try {
        await withWorkerTransition(state.workerId, async () => {
          const provisional = provisionalDispatches.get(sessionId);
          const current = autoBridge.get(sessionId);
          // 本轮清理删条目后迟到的回执仍归属本轮（终态先到、回报后到的设计内场景）；
          // 只有新派活的条目真正接管时才让位。
          const ownsState = current === state
            || current === undefined
            || provisional?.previousPendingIdentity === state;
          // 新一轮派活已认领该行时，旧回执只在旧 state 上记账结算，不再写 worker 行——
          // 否则迟到的旧回报会把新派活的 running 面板与 structuredReport 洗回旧结论。
          const supersedesRow = current !== undefined && current !== state;
          // 捕获之后可能又开了新轮（直连轮不换派活条目，只把 worker 行改回 running）：
          // 运行实例或轮次代号变了就说明行已属于新轮，旧回执同样只能留档，
          // 不得按旧轮保存的终态把新轮的 running 覆盖掉。与直连轮回执同款复核。
          const live = deps.getLiveSession(sessionId);
          const newerTurnOwnsRow = runtime !== undefined
            && (live !== runtime || (live?.getTurnGeneration?.() ?? undefined) !== generation);
          let rerouted = false;
          if (report && ownsState) {
            const isProgress = report.state === 'progress';
            // 远程在途窗口（codex 4817377253）：报告跨设备在途时派活已换槽，入口
            // 捕获到的是 fresh 槽位。fresh assignment 没跑过不可能产生非 progress
            // 结论：改道落到换槽时存档的旧 assignment——只写账本、不落投影
            // （worker 行已属于新 assignment 的 running），送达记账搬回存档，
            // 退役旧 assignment 的欠回报义务而不是提前结算新槽位。
            if (
              !isProgress && current !== undefined && current === state
              && !current.turnStarted
              && provisional?.previousPendingIdentity?.turnStarted
            ) {
              const archived = provisional.previousPendingIdentity;
              archived.structuredReport = report;
              if (accepted && receipt?.delivered) {
                archived.deliveredReports += 1;
                state.deliveredReports -= 1;
              }
              if (accepted && receipt?.queuedMessageId) {
                archived.queuedReportIds.add(receipt.queuedMessageId);
                state.queuedReportIds.delete(receipt.queuedMessageId);
              }
              rerouted = true;
            } else {
            state.structuredReport = report;
            // 投影随这份回执更新：入队的记下来源 id，直发的清空（队列改写不再能影响它）。
            state.latestReportQueuedId = receipt?.queuedMessageId;
            // 终态先到、回报后到：由回报侧补做映射，否则晚到的 waiting / blocked 会永久停在 done。
          if (supersedesRow || newerTurnOwnsRow) {
            // 新轮已接管面板：旧回报只留档，不落盘，也不反向改状态。
          } else if (state.terminalObserved && state.appliedReport !== report && !isProgress) {
              // 用真实终态：晚到的 ready 不能把已判 error 的轮次洗成成功。
              await applyWorkerReportState(state, report, state.terminalStatus ?? 'done');
              // 投影已经写进 worker 行：来源必须同时登记，否则终态收尾清掉派活条目后，
              // 队列内容再被改写时就找不到这份投影的来源，没法作废它。
              recordPendingReportSource(sessionId, receipt?.queuedMessageId);
            } else if (!settleObligation && !isProgress) {
              // 跨设备：终态在远端机器上观察，Lead 侧等不到 terminal 事件——
              // 结论当场映射（waiting→idle、failed→error、dropped→done 照常生效），
              // appliedReport 同时成为迟到 terminal 的映射栅栏，不会二次映射。
              await applyWorkerReportState(state, report, 'done');
              recordPendingReportSource(sessionId, receipt?.queuedMessageId);
            } else if (!state.terminalObserved) {
              // 终态还没到：至少把最新回报落盘，面板与通知不读旧问题。
              await deps.setWorkerLatestReport(state.workerId, report);
              // 记录来源以便终态后改写仍能命中；直发/插话回报无 queued id，
              // 同时清掉上一轮残留来源，避免改写旧消息误清这份新回报。
              recordPendingReportSource(sessionId, receipt?.queuedMessageId);
            }
            }
          }
          if (settleObligation && accepted && settlesReport && ownsState && !rerouted) settlePendingReport(state);
        });
      } finally {
        state.reportsInFlight.delete(settled);
        release();
      }
    };
};

  return {
    dispatchWorkerTask,
    sendToWorker,
    interruptWorker,
    idleWorker,
    archiveWorker,
    updateWorker,
    resolveWorkerSession,
    listWorkerQueuedMessages,
    updateWorkerQueuedMessage,
    cancelWorkerQueuedMessage,
    mergeWorkerQueuedMessages,
    steerWorkerQueuedMessage,
    moveWorkerQueuedMessage,
    holdWorkerQueuedMessage,
    releaseOwnQueueHold,
    captureWorkerText(sessionId, text, opts) {
      const state = autoBridge.get(sessionId);
      if (!state?.pending || text.length === 0) return;
      state.capturedText =
        opts?.isFinal === true
          ? text.slice(-MAX_CAPTURED_TEXT)
          : (state.capturedText + text).slice(-MAX_CAPTURED_TEXT);
    },
    clearAutoBridgeState(sessionId) {
      clearRuntimeState(sessionId);
    },
    forgetSessionMemoryState(sessionId) {
      // 会话终结的整本回收：派活主张账（Lead 键）+ 本会话的三张回报账（Worker 键）。
      // 挂在共用主体上，桌面与宿主两条关闭路径同源；漏一张都会让长驻进程里的
      // 已关会话仍可通过服务地图触达（含整段回报原文）。
      forgetLeadDispatchLedger(sessionId);
      autoBridge.delete(sessionId);
      directTurnOutcomes.delete(sessionId);
      pendingReportSourceBySession.delete(sessionId);
      assignmentEpochBySession.delete(sessionId);
    },
    async workerReportQueuedContentMutated(sessionId, queuedMessageIds) {
      const state = autoBridge.get(sessionId);
      const sourceId = state?.latestReportQueuedId ?? pendingReportSourceBySession.get(sessionId);
      if (!sourceId || !queuedMessageIds.includes(sourceId)) return;
      const link = await deps.getWorkerLinkBySessionId(sessionId);
      if (!link) return;
      await withWorkerTransition(link.workerId, async () => {
        const current = autoBridge.get(sessionId);
        // 复核必须无条件：过渡期间更新的回执（含终局已清 AutoBridgeState 的直连轮）
        // 可能已消费同一来源并写入更新的投影，旧队列改写不得再清它。
        if ((current?.latestReportQueuedId ?? pendingReportSourceBySession.get(sessionId)) !== sourceId) return;
        if (current) {
          current.structuredReport = undefined;
          current.latestReportQueuedId = undefined;
        } else {
          // 直连轮的结论记在同一本账里：来源消息被改写后，旧结论不得被终态分支复活。
          const direct = directTurnOutcomes.get(sessionId);
          if (direct) direct.structuredReport = undefined;
        }
        pendingReportSourceBySession.delete(sessionId);
        // 消息内容已变，投影不再声称任何状态；面板回到无标记，通知不再复用旧问题。
        await deps.setWorkerLatestReport(link.workerId, null);
      });
      deps.broadcastOrcaWorkerChanged(link.leadSessionId);
    },
    async recordWorkerReport(sessionId, report, expectedTurn) {
      // 捕获时的派活身份；await 之后可能已被新派活替换（那会清空 latest_report），
      // 必须在同一 worker transition 内复核，否则旧进度会写进新一轮甚至挂到它的通知上。
      const captured = autoBridge.get(sessionId);
      // 直连轮（无派活）没有 identity 可比：归属必须在捕获时冻结运行实例与轮次代号，
      // 写入前复核，否则换轮后的迟到 progress 会写进新轮的投影。
      const capturedLive = deps.getLiveSession(sessionId);
      const capturedGeneration = capturedLive?.getTurnGeneration?.();
      const link = await deps.getWorkerLinkBySessionId(sessionId);
      if (!link) return;
      await withWorkerTransition(link.workerId, async () => {
        // 身份复核必须无条件：直连 Worker 轮（无派活）的 captured 为 undefined，
        // 若新派活恰好装上了新的 identity，旧进度同样不得写进它。
        const current = autoBridge.get(sessionId);
        if (current !== captured) return;
        // 入口身份对账（类 A）：expectedTurn 冻结于 handler 第一行，跨过
        // resolveWorkerLink 的 await 后仍代表调用时刻的回合。
        if (turnIdentityIsStale(sessionId, expectedTurn)) return;
        // 轮次身份复核：捕获到落地之间可能换了轮（直连轮不换派活条目，只把行改回 running）。
        // 派活条目可能还在，但行已经属于新轮，迟到 progress 不得写进新轮的投影。
        const live = deps.getLiveSession(sessionId);
        const turnMovedOn = live !== capturedLive
          || (live?.getTurnGeneration?.() ?? undefined) !== capturedGeneration;
        // 直连轮：捕获时没有 live session、之后才出现的也算换轮。
        // 派活轮：捕获时没有 live session 就无从比对，不据此丢进度。
        if (turnMovedOn && (!current || capturedLive !== undefined)) return;
        // 终段回报已被 send_to_lead 接受入档后，迟到的 progress 是遥测：不得覆盖结论，
        // 否则终端回合会按 progress 跳过结算，把已判定的结论语义退化回 raw 状态。
        if (ledgerHasConclusion(current)) return;
        // 直连轮（无派活）：同一本账、同一套规则——结论已入档后，迟到 progress 同样是遥测。
        if (!current && ledgerHasConclusion(directTurnOutcomes.get(sessionId))) return;
        // fresh 槽护栏（codex 4817377253）：owner 侧 record 的非 progress 结论落在
        // 未开跑的 fresh 槽位上，只可能是跨设备在途窗口——改道写换槽时存档的旧
        // assignment 账本，不落投影（worker 行已属于新 assignment 的 running）。
        const archivedFresh = report.state !== 'progress' && !!current && !current.turnStarted
          ? provisionalDispatches.get(sessionId)?.previousPendingIdentity : undefined;
        const reroutedFresh = archivedFresh?.turnStarted ? archivedFresh : undefined;
        if (reroutedFresh) {
          reroutedFresh.structuredReport = report;
        } else if (current) {
          current.structuredReport = report;
          // progress 不入队，没有可被队列编辑触碰的来源。
          current.latestReportQueuedId = undefined;
        }
        // 只记最新进度：不结算欠回报、不改 worker 状态，面板与通知读得到即可。
        // 新进度覆盖 latest_report 后，残留的旧排队来源会让改写误清这份进度。
        pendingReportSourceBySession.delete(sessionId);
        if (!reroutedFresh) await deps.setWorkerLatestReport(link.workerId, report);
      });
      deps.broadcastOrcaWorkerChanged(link.leadSessionId);
    },
    captureLocalWorkerReport(sessionId, expectedTurn) {
      return captureWorkerReportImpl(sessionId, true, expectedTurn);
    },
    /**
     * 跨设备回报（manageWorkerStatus:false）的只落结论变体：与本地回执同一条数据
     * 路径（latest_report 投影 + 六态映射 + 队列来源登记），但不结算欠回报——
     * 结算权在持有已回报派活输入的远程运行时（runReportDelivery 的 settleTeam）。
     */
    persistWorkerReportOutcome(sessionId, expectedTurn) {
      return captureWorkerReportImpl(sessionId, false, expectedTurn);
    },
    captureWorkerTurnIdentity(sessionId) {
      const runtime = deps.getLiveSession(sessionId);
      return {
        turnGeneration: runtime?.getTurnGeneration?.(),
        runtime,
        assignment: assignmentEpochBySession.get(sessionId) ?? 0,
      };
    },
    workerReportWithdrawalStanding(sessionId, queuedMessageId) {
      const state = autoBridge.get(sessionId);
      if (!state) return 'untracked';
      // Same boundary as captureLocalWorkerReport: once the assignment's product turn ended,
      // a later direct user turn is not that assignment.
      const runtime = deps.getLiveSession(sessionId);
      if (state.productTerminal && (
        state.productTerminal.runtime !== runtime
        || state.productTerminal.turnGeneration !== runtime?.getTurnGeneration?.()
      )) return 'untracked';
      if (!state.queuedReportIds.has(queuedMessageId)) return 'other-assignment';
      return state.deliveredReports > 0 || state.queuedReportIds.size > 1 ? 'covered' : 'last';
    },
    forgetWorkerQueuedReports(sessionId, queuedMessageIds) {
      const state = autoBridge.get(sessionId);
      if (!state) return;
      for (const id of queuedMessageIds) state.queuedReportIds.delete(id);
    },
    adoptWorkerQueuedReport(sessionId, queuedMessageId) {
      autoBridge.get(sessionId)?.queuedReportIds.add(queuedMessageId);
    },
    async settleReportedWorker(capture, commit) {
      const link = await deps.getWorkerLinkBySessionId(capture.sessionId);
      if (!link) return;
      await withWorkerTransition(link.workerId, async () => {
        const ownsReport = !!capture.autoBridgeIdentity
          && autoBridge.get(capture.sessionId) === capture.autoBridgeIdentity;
        if (commit) {
          // The remote commit persists pending inputs and status in one SQL update.
          // All fallible reads happen first; clear memory only after that commit succeeds.
          if (!await commit(ownsReport) || !ownsReport) return;
        } else {
          if (!ownsReport) return;
          await deps.updateWorkerStatus(link.workerId, 'done');
        }
        // 类 D 守卫（codex 7ASlge/greptile 7ASo5B 2026-12-07）：结算的通用 done
        // 不得洗掉本回合已落的结构化结论映射（waiting→idle、failed→error）。
        const settledState = autoBridge.get(capture.sessionId);
        const applied = settledState?.appliedReport;
        if (ownsReport && applied && applied.state !== 'progress') {
          await applyReportOutcome(link.workerId, link.leadSessionId, applied, 'done');
        }
        clearRuntimeState(capture.sessionId);
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      });
    },
    hasPendingWorkerReports,
    restoreWorkerPendingReport(sessionId, input) {
      if (autoBridge.has(sessionId)) return;
      const state = setPending(sessionId, input);
      state.ready = true;
      // 重启前可能已经写入 done/error，但回报仍未被 Lead 接收。
      state.retryAfterRejectedDelivery = true;
    },
    captureWorkerTerminalTurn,
    noteWorkerProductTerminal,

    async handleWorkerTurnStarted(sessionId) {
      const link = await deps.getWorkerLinkBySessionId(sessionId);
      if (!link) return;

      // 新 turn 开始意味着旧 done 状态已被取代,悬置的补确认不再有意义(#3153)。
      // 作废必须放在 transition 临界区内、running 提交之后:ack 的登记同样发生在
      // 临界区内,若在临界区外提前 delete,旧 done 的 ack 可以插队在 delete 之后、
      // running 提交之前重新登记(active-turn 守卫只看 live session,不看持久化
      // status 是否已推进),脏 entry 会存活到新 turn 的 terminal 边界被消费,
      // 绕过「done 保持到用户看到为止」的可见性语义直接 idle。
      await withWorkerTransition(link.workerId, async () => {
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        if (!worker) return;

        // 新 turn 开始即身份推进：上一轮的回报不再描述当前状态，面板标记与未读
        // 判定都必须作废旧值。终态被拒为陈旧（captureWorkerTurnIdentity 对账）
        // 或终态仍在途中时，持久行可能仍是 running——新轮启动必须在 running 行
        // 上也清掉 latest_report，否则新轮 done 的投影仍带旧 dropped/结论，会压
        // 制新结果的未读提示。对已 running 行重复写 running 幂等，清屏语义不变。
        await deps.updateWorkerStatus(link.workerId, 'running', null);
        // 新轮启动被观测到即当前槽位 assignment 已开跑：此后非 progress 结论
        // 才允许落这个槽位（fresh 护栏的前置证据，codex 4817377253）。
        const currentAssignment = autoBridge.get(sessionId);
        if (currentAssignment) currentAssignment.turnStarted = true;
        // 直连结论的账本同样只属于上一轮：残留的旧 report 会把新轮 progress
        // 当成迟到的遥测拦掉（与 running 结束路径不消费账本的两轮场景）。
        directTurnOutcomes.delete(sessionId);
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      });
      // running 提交后旧 entry 已不可能被重新登记,此时清理才是可靠的。
      deferredDoneAcknowledgements.delete(link.workerId);
    },
    async handleWorkerTerminalTurn(params) {
      // The event adapter captures before it wakes queue drain or awaits the
      // turn-start sequencer. Direct callers fall back to an immediate capture.
      const capture =
        params.capture?.sessionId === params.sessionId
          ? params.capture
          : captureWorkerTerminalTurn(params.sessionId);
      noteWorkerProductTerminal(capture);
      let manualInterruptOwnership = capture.manualInterrupt;
      const autoBridgeAtEntry = capture.autoBridgeIdentity;
      const ownsRuntime = () => {
        if (capture.runtime === undefined) return true;
        const live = deps.getLiveSession(params.sessionId);
        if (capture.runtime === null) return !live;
        // A runtime that closed without being replaced (e.g. unexpected stream EOF) still
        // owns this terminal; only a replacement runtime or newer generation supersedes it.
        if (live && live !== capture.runtime) return false;
        return capture.runtime.getTurnGeneration?.() === capture.turnGeneration;
      };
      const link = await deps.getWorkerLinkBySessionId(params.sessionId);
      if (!link) return;

      let retryAcknowledgeDone = false;
      let retryAuthority: (() => Promise<void>) | undefined;
      let manualInterruptSuppressed = false;
      for (;;) {
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        let staleTerminal = false;
        let completionState: AutoBridgeState | undefined;
        let provisionalWait:
          | {
              settlement: Promise<ProvisionalDispatchSettlement>;
              capturedIdentity: 'previous' | 'current';
            }
          | undefined;
        await withWorkerTransition(link.workerId, async () => {
          const currentAutoBridge = autoBridge.get(params.sessionId) ?? null;
          const currentManualInterrupt = deps.getManualInterrupt(params.sessionId);
          const previous = findProvisionalPrevious(params.sessionId, autoBridgeAtEntry);
          if (previous && manualInterruptOwnership === previous.previousManualInterrupt) {
            provisionalWait = { settlement: previous.settlement, capturedIdentity: 'previous' };
            return;
          }
          const provisional = provisionalDispatches.get(params.sessionId);
          if (provisional) {
            if (
              autoBridgeAtEntry === provisional.currentPending &&
              manualInterruptOwnership === currentManualInterrupt
            ) {
              provisionalWait = {
                settlement: provisional.settlement,
                capturedIdentity: 'current',
              };
              return;
            }
          }

          // A newer Lead assignment owns a different report identity; preserve that path.
          if (currentAutoBridge !== autoBridgeAtEntry) {
            staleTerminal = true;
            return;
          }
          if (!ownsRuntime()) {
            // Direct-user B can reuse A's report identity. Settle only A's obligation:
            // its old terminal must not write B's status or clear B's Stop/provisional state.
            const state = autoBridge.get(params.sessionId);
            if (state?.pending && !manualInterruptOwnership) completionState = state;
            else if (state) deletePendingReport(params.sessionId);
            return;
          }
          if (currentManualInterrupt !== manualInterruptOwnership) {
            staleTerminal = true;
            return;
          }
          if (!worker) {
            deferredDoneAcknowledgements.delete(link.workerId);
            clearRuntimeState(params.sessionId);
            return;
          }

          const state = autoBridge.get(params.sessionId);
          if (worker.status === 'done' || worker.status === 'error' || worker.status === 'idle') {
            const direct = directTurnOutcomes.get(params.sessionId);
            if (direct?.structuredReport && (!direct.turnGeneration || direct.turnGeneration === capture.turnGeneration)
              && !ledgerConclusionMapped(direct, direct.structuredReport)) {
              // 直连结论先到：按真实终态补映射（error 终态不得被 ready 预写的 done 洗掉）。
              // 账不删：它是同轮迟到 progress 的栅栏，随轮存活到下一轮开始。
              direct.appliedReport = direct.structuredReport;
              await applyReportOutcome(link.workerId, link.leadSessionId, direct.structuredReport, params.status);
              retryAuthority = deferredDoneAcknowledgements.get(link.workerId)?.assertDeliveryCurrent;
              retryAcknowledgeDone =
                worker.status === 'done' && deferredDoneAcknowledgements.delete(link.workerId);
              clearRuntimeState(params.sessionId);
              return;
            }
            if (direct && direct.turnGeneration !== undefined && direct.turnGeneration !== capture.turnGeneration) {
              directTurnOutcomes.delete(params.sessionId);
            }
            // 只登记直连轮（无派活）的真实终态；派活轮的结算账在 AutoBridgeState 上。
            if (!state) {
              const entry = directTurnOutcomes.get(params.sessionId);
              if (entry && entry.turnGeneration === capture.turnGeneration) {
                entry.terminalStatus = params.status;
              } else {
                directTurnOutcomes.set(params.sessionId, {
                  turnGeneration: capture.turnGeneration,
                  terminalStatus: params.status,
                });
              }
            }
            if (state?.pending && (state.terminalObserved || state.retryAfterRejectedDelivery)) {
              completionState = state;
              return;
            }
            // (#3153) done 的回报 settle 会先于本 turn 终止落库,renderer「看到 done
            // 即 ack」在 active-turn 守卫处被拒后没有重试闭环,worker 会永久停在 done
            // (runtime/attention 悬置)。这里在该 turn 的 terminal 边界补一次收口;
            // 没登记过被拒确认的 done 保持原样(维持「done 保持到用户看到为止」语义)。
            retryAuthority = deferredDoneAcknowledgements.get(link.workerId)?.assertDeliveryCurrent;
            retryAcknowledgeDone =
              worker.status === 'done' && deferredDoneAcknowledgements.delete(link.workerId);
            clearRuntimeState(params.sessionId);
            return;
          }

          if (manualInterruptOwnership) {
            await deps.markWorkerIdle(link.workerId);
            deps.broadcastOrcaWorkerChanged(link.leadSessionId);
            clearRuntimeState(params.sessionId);
            manualInterruptSuppressed = true;
            return;
          }

          // 结构化回报的六态映射只在一处做（applyWorkerReportState）；已映射过的
          // （终态先到、回报后到时由回报侧补映射）不再覆盖。无结构化回报时保持旧路径。
          if (state) state.terminalStatus = params.status;
          const structured = state && state.structuredReport && !ledgerConclusionMapped(state, state.structuredReport)
            && state.structuredReport.state !== 'progress'
            ? state.structuredReport
            : undefined;
          if (state && structured) {
            await applyWorkerReportState(state, structured, params.status);
          } else {
            // 直连轮（无派活）的结论先到、终态后到：按真实终态补映射，
            // 否则 failed 会被 raw done 洗掉、waiting 也回不到 idle。
            const direct = directTurnOutcomes.get(params.sessionId);
            const directMatches = Boolean(direct) && (!direct!.turnGeneration || !capture.turnGeneration || direct!.turnGeneration === capture.turnGeneration);
            if (!state && directMatches && direct!.structuredReport && !ledgerConclusionMapped(direct, direct!.structuredReport)) {
              // 应用结论不删账：这本账是同轮迟到 progress 的栅栏，随轮存活到下一轮开始。
              direct!.appliedReport = direct!.structuredReport;
              await applyReportOutcome(link.workerId, link.leadSessionId, direct!.structuredReport, params.status);
            } else {
              await deps.updateWorkerStatus(link.workerId, params.status);
              // 只登记直连轮（无派活）的真实终态：回报若在终态之后到达，仍按此终态补映射。
              if (!state) {
                const entry = directTurnOutcomes.get(params.sessionId);
                if (entry && entry.turnGeneration === capture.turnGeneration) {
                  entry.terminalStatus = params.status;
                } else {
                  directTurnOutcomes.set(params.sessionId, {
                    turnGeneration: capture.turnGeneration,
                    terminalStatus: params.status,
                  });
                }
              }
            }
          }
          if (state) state.terminalObserved = true;
          deps.broadcastOrcaWorkerChanged(link.leadSessionId);
          if (state && !state.pending) clearRuntimeState(params.sessionId);
          else completionState = state;
        });

        if (provisionalWait) {
          // Commit/rollback needs the same transition lock. Wait only after releasing it, then
          // re-read durable/runtime state before deciding whether this captured terminal owns it.
          const settlement = await provisionalWait.settlement;
          if (
            provisionalWait.capturedIdentity === 'previous' &&
            settlement.outcome === 'rolled-back'
          ) {
            manualInterruptOwnership = settlement.manualInterrupt;
            continue;
          }
          if (
            provisionalWait.capturedIdentity === 'current' &&
            settlement.outcome === 'committed'
          ) {
            continue;
          }
          return;
        }
        if (staleTerminal) return;
        if (completionState) {
          const sourceMessageClientId = params.sourceMessageClientId ?? capture.sourceMessageClientId;
          await bridgeWorkerCompletion(
            params.sessionId,
            sourceMessageClientId ? { ...params, sourceMessageClientId } : params,
            completionState,
          );
          // Manual acceptance can win while terminal waits outside the lock.
          await withWorkerTransition(link.workerId, async () => {
            if (completionState && autoBridge.get(params.sessionId) === completionState && !completionState.pending) {
              // A new direct-user turn may also start while delivery waits outside the lock.
              if (ownsRuntime()) clearRuntimeState(params.sessionId);
              else deletePendingReport(params.sessionId);
            }
          });
        }
        break;
      }

      if (manualInterruptSuppressed && manualInterruptOwnership) {
        deps.log.info('worker manual interrupt: suppressed auto-bridge', {
          workerId: link.workerId,
          leadSessionId: link.leadSessionId,
          sessionId: params.sessionId,
          reason: manualInterruptOwnership.reason,
          status: params.status,
        });
      }
      if (!retryAcknowledgeDone) return;
      const acknowledged = await idleWorker(
        {
          callerLeadSessionId: link.leadSessionId,
          workerId: link.workerId,
          expectedStatus: 'done',
        },
        // 补收口重试被拒时不得重新登记,保证 fire-once(见 idleWorker 的 opts 注释)。
        { deferredRetry: true, assertCurrent: retryAuthority },
      ).catch((err): OrcaOkResult => ({ ok: false, errorCode: 'INTERNAL', message: err instanceof Error ? err.message : String(err) }));
      if (!acknowledged.ok) {
        deps.log.info('orca deferred done acknowledgement skipped', {
          workerId: link.workerId,
          leadSessionId: link.leadSessionId,
          sessionId: params.sessionId,
          errorCode: acknowledged.errorCode,
          message: acknowledged.message,
        });
      }
    },
  };
}
