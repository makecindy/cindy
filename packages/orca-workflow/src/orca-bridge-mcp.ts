import { randomUUID } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  isTerminalAgentErrorEvent,
  ORCA_NESTED_REPORT_ERROR_CODE,
  ORCA_NESTED_REPORT_ERROR_MESSAGE,
  toSessionDispatchOutcome,
} from '@cindy/maker-core';
import type {
  AgentEvent,
  AgentKind,
  Logger,
  Maker,
  McpProvider,
  McpProviderContext,
  Session,
  SessionDispatchOutcome,
} from '@cindy/maker-core';
import {
  isProductTurnDoneEvent,
  isTurnContinuationBoundaryEvent,
} from '@cindy/maker-shared/turn-continuation';
import { promptSafeSourceName } from '@cindy/maker-shared/message-source';
import { orcaQueuePreview } from '@cindy/maker-shared/orca-queue';

const MAX_CAPTURED_TEXT = 64 * 1024;

export type OrcaWorkerStatus = 'idle' | 'running' | 'done' | 'error';

export interface OrcaPersistedSession {
  sessionId: string;
  agentKind: AgentKind;
  workingDir: string;
  model: string;
  providerId?: string | null;
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  permissionMode?: 'ask' | 'auto' | 'bypassPermissions' | 'acceptEdits' | 'plan' | 'default';
  fastMode?: boolean | 'ultrafast';
  sdkSessionId?: string;
  title?: string;
  /**
   * SSH 远端 session 的 host id。rehydrate (ensureSessionFromMeta) 必须把它
   * 带回 createSession — 缺失时远端 lead 会以远端 workingDir 在本机重建
   * (workdir check 失败或建出错误的本地 session)。
   */
  remoteHostId?: string | null;
}

export interface OrcaWorkerLink {
  workerId: string;
  workflowId: string;
  workerSessionId: string;
  leadSessionId: string;
  leadSession: OrcaPersistedSession;
}

export interface OrcaTeamStore {
  getWorkerLink: (input: {
    workerId?: string;
    workerSessionId?: string;
  }) => Promise<OrcaWorkerLink | null>;
  updateWorkerStatus: (workerId: string, status: OrcaWorkerStatus) => Promise<void>;
}

export interface OrcaLeadHistoryCursor {
  createdAt: number;
  id: string;
  rowid?: number;
}

export interface OrcaLeadHistoryMessage {
  id: string;
  role: 'user' | 'assistant';
  content: unknown;
  agentMeta: unknown;
  createdAt: number;
}

export interface OrcaLeadHistoryPage {
  items: OrcaLeadHistoryMessage[];
  nextCursor: OrcaLeadHistoryCursor | null;
  hasMore: boolean;
}

interface CapturedSessionEntry {
  sessionId: string;
  session: Session | null;
  status: OrcaWorkerStatus;
  finalText: string;
  lastEventAt: number;
  eventSeq: number;
  terminalEventSeq: number;
  captureDispose?: () => void;
  acceptanceOwner?: symbol;
}

class CapturedSessionRegistry {
  private readonly sessions = new Map<string, CapturedSessionEntry>();

  get(sessionId: string): CapturedSessionEntry | null {
    return this.sessions.get(sessionId) ?? null;
  }

  add(entry: CapturedSessionEntry): void {
    this.sessions.set(entry.sessionId, entry);
  }
}

export interface OrcaLeadVendorOptions extends Record<string, unknown> {
  orcaRole: 'lead';
  orcaLeadSessionId?: string;
}

export interface OrcaWorkerVendorOptions extends Record<string, unknown> {
  orcaRole: 'worker';
  orcaWorkflowId?: string;
  orcaLeadSessionId?: string;
  orcaWorkerId?: string;
  orcaWorkerSessionId?: string;
}

export interface OrcaBridgeMcpDeps {
  /** Host-owned routing for execution-device Workers; null means a local caller. */
  forwardRemoteWorkerTool?: (
    ctx: McpProviderContext,
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<OrcaToolResult | null>;
  getMaker: () => Maker;
  logger: Logger;
  persistUserMessage: (
    sessionId: string,
    message: { clientId: string; content: string },
  ) => Promise<void>;
  wireSession: (session: Session) => void;
  hydrateSessionRoute?: (sessionId: string, providerId: string | null) => void | Promise<void>;
  /**
   * 远端 session 重建前的 preflight (SSH 重连 / agent install / 远端 MCP
   * 注入), 与宿主 IPC create/send 路径的 remote ensure 同语义。bridge
   * rehydrate (ensureSessionFromMeta) 直调 core createSession 不经 IPC 层,
   * 必须由宿主注入本回调补齐 — 缺失时 app 重启后 worker 回报会在 SSH 未
   * 重连 / agent 未安装 / 远端无协同 MCP 的状态下重建 lead
   * (review: PR #778 codex-connector R17 P1)。仅远端 capable 的宿主注入,
   * 缺省 no-op。
   */
  ensureRemoteSessionStart?: (params: {
    sessionId: string;
    agentKind: AgentKind;
    remoteHostId: string;
    workingDir: string;
  }) => Promise<void | {
    /**
     * 宿主 preflight 归一化后的 per-session Maker Memory 开关 (全局设置
     * backfill + stale-bridge 钳制, 与 IPC create/send 路径同一套 mutate)。
     * rehydrate 的 createSession 必须用它 — 缺省 (老宿主 / no-op) 按 false
     * 保守处理, 不得在未归一化的情况下注入记忆 (review R6 P2)。
     */
    makerMemoryEnabled?: boolean;
  }>;
  orcaTeamStore?: OrcaTeamStore;
  /**
   * Capture before dispatch; finish once on acceptance or failure, never at queued drain.
   * The receipt says whether the report reached the Lead now (direct or same-turn steer) or
   * waits in its queue under `queuedMessageId`, where the Worker may still withdraw it.
   */
  captureLocalWorkerReport?: (
    sessionId: string,
    expectedTurn?: OrcaWorkerTurnIdentity,
  ) => (accepted: boolean, receipt?: OrcaWorkerReportReceipt) => Promise<void>;
  /**
   * Cross-device variant of the same receipt path (latest_report projection, six-state outcome
   * mapping, queue-source registration) that does NOT settle the Lead obligation: settlement
   * of the reported inputs belongs to the remote runtime (runReportDelivery's settleTeam).
   * P2 2026-12-07: without it a cross-device `manageWorkerStatus:false` report was rendered
   * but never persisted, so waiting/failed never mapped and dropped never cleared unread.
   */
  persistWorkerReportOutcome?: (
    sessionId: string,
    expectedTurn?: OrcaWorkerTurnIdentity,
  ) => (accepted: boolean, receipt?: OrcaWorkerReportReceipt) => Promise<void>;
  /**
   * Persist a report-only update (progress) without dispatching it to the Lead and
   * without settling the assignment: internal progress must cost neither a model turn
   * nor a queued message.
   */
  recordWorkerReport?: (
    sessionId: string,
    report: OrcaStructuredWorkerReport,
    expectedTurn?: OrcaWorkerTurnIdentity,
  ) => Promise<void>;
  /**
   * 类 A 守卫（codex 7ASlgi 2026-12-07）：在 handler 入口、任何 await 之前同步捕获
   * 调用方的轮次身份；持久化前由服务侧对账，轮次跨界的迟到数据不落库。
   */
  captureWorkerTurnIdentity?: (sessionId: string) => OrcaWorkerTurnIdentity | undefined;
  /**
   * Worker-scoped view and control of the Worker's own reports still waiting in its Lead's
   * queue. The bridge passes the attested Worker link; callers never choose a session id.
   */
  workerReportQueue?: OrcaWorkerReportQueueBridge;
  /**
   * Worker-scoped read-only transcript access. The bridge resolves the owning Lead from the
   * attested Worker link; callers never choose an arbitrary session id.
   */
  readLeadHistory?: (params: {
    leadSessionId: string;
    fromMs: number | null;
    limit: number;
    cursor: OrcaLeadHistoryCursor | null;
    order: 'asc' | 'desc';
  }) => Promise<OrcaLeadHistoryPage>;
  dispatchInterAgentMessage?: (params: {
    targetSessionId: string;
    rawContent: string;
    source: 'lead' | 'worker';
    senderLabel: string;
    workerId?: string;
    reportClientId?: string;
    /** Explicit visible message clientId on the sending task (e.g. remote Worker active input). */
    senderMessageClientId?: string;
    /** 仅 send_to_lead 显式选择时传入;缺省(含 auto-bridge 自动补报)等价 'queue'。 */
    delivery?: OrcaMessageDelivery;
    /** 仅 send_to_lead 显式选择时传入;true = 静默轮次，不发通知/不亮未读绿点/不放进待处理。 */
    silent?: boolean;
    onAccepted?: () => void | Promise<void>;
    onAcceptedRollback?: () => void | Promise<void>;
    meta: {
      source: string;
      context: string;
    };
  }) => Promise<{
    ok: true;
    mode: 'dispatched' | 'queued' | 'steered';
    clientId: string;
    dispatchOutcome?: unknown;
    /** 请求 steer 但消息进了队列时的原因;空闲直发不带。 */
    steerFallbackReason?: OrcaSteerFallbackReason;
  } | {
    ok: false;
    reportRejected?: true;
    dispatchOutcome?: unknown;
  }>;
}

/** 协同消息投递方式:queue = 普通直发/排队(缺省),steer = 尝试插进对方当前 turn。 */
export type OrcaMessageDelivery = 'queue' | 'steer';

/**
 * 调用方在工具调用入口同步捕获的轮次身份（codex 7ASlgi 2026-12-07）。
 * 持久化前服务侧对账：运行时实例换人或轮次代号前进 = 迟到数据，整条拒收。
 */
export interface OrcaWorkerTurnIdentity {
  turnGeneration?: number;
  runtime?: unknown;
  /** 派活 assignment 序号：排队派活被接受换槽时递增（服务侧对账）。 */
  assignment?: number;
}

/** 一份被接收的回报是当场送达 Lead,还是进了 Lead 的队列(可再撤回)。 */
export interface OrcaWorkerReportReceipt {
  delivered: boolean;
  queuedMessageId?: string;
  /** 本次回报携带的结构化状态;缺省 = 旧的自由文本回报。 */
  report?: OrcaStructuredWorkerReport;
}

/**
 * Worker 结构化回报的六态。
 * progress 只是内部进度(不结算、不打扰);waiting 是本轮干净结束;
 * ready 完成有结论;blocked / failed 等人工;dropped 无需处理。
 */
export const ORCA_WORKER_REPORT_STATES = [
  'progress',
  'waiting',
  'ready',
  'blocked',
  'failed',
  'dropped',
] as const;
export type OrcaWorkerReportState = (typeof ORCA_WORKER_REPORT_STATES)[number];

/**
 * send_to_lead 只接受五个终段状态。progress 是遥测不是结论：走独立的
 * report_progress 工具，从结构上与派发/Lead/队列/结算互不相干。
 */
export const ORCA_WORKER_SETTLING_REPORT_STATES = [
  'waiting',
  'ready',
  'blocked',
  'failed',
  'dropped',
] as const;
export type OrcaWorkerSettlingReportState = (typeof ORCA_WORKER_SETTLING_REPORT_STATES)[number];

/**
 * 结构化回报的 Lead 可见文本。报告是 Lead 要读的内容,不是宿主私货回执:
 * 证据与问题必须跟 message 一起进入 Lead 的消息和历史记录。
 */
export function formatWorkerReportForLead(
  report: OrcaStructuredWorkerReport,
  message: string,
): string {
  // 远程转发已把字段内嵌进 message（旧版 Lead 兼容段）；新版在这里剥掉，
  // 证据只从 report 字段渲染一份。
  const body = stripOrcaReportCompatFromMessage(message, report).trim();
  const lines = [
    body,
    '',
    `[Orca Worker report: ${report.state}]`,
    ...[
      compatSection('Question', report.question),
      compatSection('Summary', report.summary),
      compatSection('Verification', report.verification),
      compatSection('Risk', report.risk),
    ].filter((line): line is string => line !== null),
  ];
  return lines.join('\n');
}

/** 结构化回报载荷;缺省时与本变更前完全一致。 */
export interface OrcaStructuredWorkerReport {
  state: OrcaWorkerReportState;
  /** 至多一条、具体可回答的问题;blocked 时必须给出。 */
  question?: string;
  /** 本次做了什么、结果是什么。 */
  summary?: string;
  /** 实际跑过的验证。 */
  verification?: string;
  /** 已知风险或未覆盖项。 */
  risk?: string;
}

/** 跨版本兼容段的标记行。 */
export const ORCA_REPORT_COMPAT_MARKER = '[Report details]';

const compatSection = (label: string, value?: string) =>
  value && value.trim() ? `${label}: ${value.trim()}` : null;

/**
 * 远程转发前的跨版本兼容：旧版 Lead 的 invokeTool schema 没有 report 字段
 * （会被剥掉），先把证据字段以纯文本段内嵌进 message；新版 Lead 在
 * formatWorkerReportForLead 里剥掉同标记段，避免双份。
 */
export function embedOrcaReportCompatInMessage(
  message: string,
  report: OrcaStructuredWorkerReport | undefined | null,
): string {
  if (!report || typeof message !== 'string') return message;
  const compatLines = [
    // State 必须在段里（codex-connector P2 2026-12-07）：新提示词把结论放进
    // report 字段而非正文，旧 Lead 只剩这段能拿到 blocked/failed/dropped/waiting
    // 信号；新版 Lead 剥整段，不会双份。
    compatSection('State', report.state),
    compatSection('Question', report.question),
    compatSection('Summary', report.summary),
    compatSection('Verification', report.verification),
    compatSection('Risk', report.risk),
  ].filter((line): line is string => line !== null);
  if (!compatLines.length) return message;
  return `${message.trimEnd()}\n${ORCA_REPORT_COMPAT_MARKER}\n${compatLines.join('\n')}`;
}

/** 内嵌段与本次 report 字段吻合才算兼容段（fmfs#2 2026-12-07：防误截 Worker 正文）。 */
export function orcaReportCompatMatches(block: string, report: OrcaStructuredWorkerReport): boolean {
  // 多行值（greptile 4816987136 2026-12-07）：发送端把多行值原样展开进段内，
  // 逐行 includes 永远失配 → 段保留 + 结构化重复。改成归一化后的整段子串匹配。
  const normalized = block.replace(/\r\n/g, '\n').trim();
  const lines = normalized.split('\n').map((line) => line.trim());
  const stateLine = lines.find((line) => line.startsWith('State:'));
  if (!stateLine || stateLine.slice('State:'.length).trim() !== report.state) return false;
  const has = (label: string, value: string | undefined) =>
    !value?.trim()
    || normalized.includes(`${label}: ${value.trim().replace(/\r\n/g, '\n')}`);
  return has('Question', report.question)
    && has('Summary', report.summary)
    && has('Verification', report.verification)
    && has('Risk', report.risk);
}

/** 新版 Lead 收到内嵌段时剥掉（证据由 report 字段渲染，避免双份）。 */
export function stripOrcaReportCompatFromMessage(
  message: string,
  report?: OrcaStructuredWorkerReport,
): string {
  if (typeof message !== 'string') return message;
  // CRLF 容差（greptile 4816987136 2026-12-07）：定位归一，返回值不动原文行尾。
  const lfMarker = `\n${ORCA_REPORT_COMPAT_MARKER}\n`;
  const crlfMarker = `\r\n${ORCA_REPORT_COMPAT_MARKER}\r\n`;
  const idxLf = message.lastIndexOf(lfMarker);
  const idxCrLf = message.lastIndexOf(crlfMarker);
  const useCrLf = idxCrLf > idxLf;
  const idx = useCrLf ? idxCrLf : idxLf;
  if (idx === -1) return message;
  const markerLen = useCrLf ? crlfMarker.length : lfMarker.length;
  // fmfs#2：只有标记段与本次 report 的字段吻合才剥离；Worker 自己写的同名文本块
  // （字段对不上）原样保留——兼容段只可能来自发送端转发器。
  if (report && !orcaReportCompatMatches(message.slice(idx + markerLen), report)) {
    return message;
  }
  return message.slice(0, idx);
}

/** 经 resolveWorkerLink 核实的 Worker 身份。 */
export interface OrcaWorkerReportQueueIdentity {
  workerId: string;
  workerSessionId: string;
  leadSessionId: string;
}

/** Worker 自己发给 Lead、仍在 Lead 队列里等待的一条回报。 */
export interface OrcaWorkerQueuedReport {
  queuedMessageId: string;
  /** Lead 整个等待队列里的下标(0 = 下一条)。 */
  position: number;
  content: string;
  consuming: boolean;
}

export interface OrcaWorkerReportQueueStatus {
  leadIsWorking: boolean;
  willQueue: boolean;
  queuePaused: boolean;
  /** Lead 队列里全部等待中的消息数;其他发送方的条目只计数,不给正文。 */
  queuedCount: number;
  reports: OrcaWorkerQueuedReport[];
}

type OrcaWorkerReportQueueFailure = {
  ok: false;
  errorCode: string;
  message: string;
  status?: OrcaWorkerReportQueueStatus;
};

/** 宿主实现见 apps/desktop 的 orcaWorkerReportQueue.ts;只开放 Worker 自己发的条目。 */
export interface OrcaWorkerReportQueueBridge {
  list(identity: OrcaWorkerReportQueueIdentity): Promise<OrcaWorkerReportQueueStatus>;
  update(
    params: OrcaWorkerReportQueueIdentity & { queuedMessageId: string; message: string },
  ): Promise<{ ok: true; queuedMessageId: string } | OrcaWorkerReportQueueFailure>;
  cancel(
    params: OrcaWorkerReportQueueIdentity & { queuedMessageId: string },
  ): Promise<{ ok: true; queuedMessageId: string } | OrcaWorkerReportQueueFailure>;
  merge(
    params: OrcaWorkerReportQueueIdentity & { queuedMessageIds: string[]; message: string },
  ): Promise<
    | { ok: true; queuedMessageId: string; status: OrcaWorkerReportQueueStatus }
    | OrcaWorkerReportQueueFailure
  >;
}

/** 请求 steer 但未插成、消息进入队列时的原因。 */
export type OrcaSteerFallbackReason = 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';

function text(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    isError,
  };
}

export type OrcaToolResult = ReturnType<typeof text>;

type RegisterWorkerTool = <S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  handler: (args: z.output<z.ZodObject<S>>) => Promise<OrcaToolResult>,
) => void;

type OrcaSendSource = 'mcp-tool' | 'auto-bridge';
type HostOrcaDispatch = {
  hostDispatched: true;
  queued: boolean;
  steered: boolean;
  /** Queue id of the message when it queued; the Worker manages it by this id. */
  clientId: string;
  steerFallbackReason?: OrcaSteerFallbackReason;
};

interface OrcaSendMeta {
  source: OrcaSendSource;
  entrypoint: string;
  sessionId: string;
  agentKind?: string;
  action: string;
  context: string;
  workerId?: string;
  leadSessionId?: string;
  workerStatus?: OrcaWorkerStatus;
  autoBridgePending?: boolean;
}

interface SanitizedOrcaSendError {
  errorName?: string;
  errorCode?: string;
  errorKind?: string;
  safeMessage?: string;
}

const ORCA_SEND_OWNER = 'orca-workflow';
/** Tools that change what the Lead reads; nested agents report to the Worker instead. */
const ROOT_ONLY_WORKER_TOOLS: ReadonlySet<string> = new Set([
  'send_to_lead',
  'report_progress',
  'update_queued_report',
  'cancel_queued_report',
  'merge_queued_reports',
]);
/** 远程 Worker 通道白名单；与 @cindy/device-link 的 ORCA_REMOTE_WORKER_BRIDGE_TOOLS 同步维护。 */
const REMOTE_WORKER_SERVED_TOOLS: ReadonlySet<string> = new Set([
  'send_to_lead',
  'read_lead_history',
  'read_lead',
  'lead_status',
]);
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const SAFE_SEND_ERROR_CODES = new Set(['SESSION_RUNNING']);

// 进度遥测的两套措辞：本地通道有 report_progress 可点名；远程通道不注册这个工具
// （REMOTE_WORKER_SERVED_TOOLS），说明必须与实际工具面一致（评审 2026-12-06）。
const PROGRESS_HINT_LOCAL = 'progress is NOT accepted here — it belongs to the report_progress tool.';
const PROGRESS_HINT_REMOTE = 'progress is NOT accepted here: this channel has no progress tool — omit it and give the turn\'s conclusion in message.';
const PROGRESS_ERROR_LOCAL = 'progress is telemetry, not a conclusion: report it with the report_progress tool';
const PROGRESS_ERROR_REMOTE = 'progress is telemetry, not a conclusion: this channel has no progress tool, and it never settles or contacts the Lead — send your conclusion with a settling state instead.';

export const REPORT_PROGRESS_TOOL_DESCRIPTION = [
  'Pass the worker_id.',
  'Internal telemetry only: records progress for the panel without contacting, waking, or queueing anything for the Lead.',
  'Never carries a question; if a person must answer, that is send_to_lead with state=blocked.',
  'The assignment keeps running; this tool settles nothing.',
].join(' ');

export const SEND_TO_LEAD_TOOL_DESCRIPTION = [
  'Pass the worker_id from the latest Lead message.',
  'The assigned Orca Worker\'s direct reporting channel to the Lead.',
  'Native subagents are internal helpers, so they return findings to the Worker instead of calling this tool.',
  'Call once per turn with the final report or one blocking question; do not send progress, partial findings, or same-turn corrections.',
  'Set report.state and put the full evidence (summary / verification / risk) there, not in extra messages.',
  'At most one concrete question; mark drafts unfinished.',
  'After a question, stop and wait for send_to_worker.',
  'If the Lead is blocked waiting on this report, delivery=steer delivers it into the Lead\'s current turn; otherwise keep the default.',
].join(' ');

// 这四段说明会进入每个 Codex / Pi 任务的工具列表(bridge 对它们全局可见),保持简短。
export const GET_LEAD_QUEUE_STATUS_TOOL_DESCRIPTION = [
  'Pass your worker_id.',
  'Read-only: whether the Lead is busy, and your own reports still waiting in its queue (position = index in the whole queue).',
  'Messages from other senders are only counted, never shown. Does not wake the Lead; do not poll.',
].join(' ');

export const UPDATE_QUEUED_REPORT_TOOL_DESCRIPTION = [
  'Pass your worker_id.',
  'Replace the full text of one of your own reports still waiting in the Lead\'s queue; its id and position stay.',
  'Use it instead of sending a message that tells the Lead to ignore an earlier one.',
  'Errors: QUEUED_MESSAGE_NOT_FOUND (already read), MESSAGE_CONSUMING, NOT_YOUR_MESSAGE.',
].join(' ');

export const CANCEL_QUEUED_REPORT_TOOL_DESCRIPTION = [
  'Pass your worker_id.',
  'Withdraw one of your own queued reports that another message of yours already covers; the Lead never sees it.',
  'LAST_REPORT means the Lead would hear nothing from you: use update_queued_report instead.',
  'Other errors: QUEUED_MESSAGE_NOT_FOUND, MESSAGE_CONSUMING, NOT_YOUR_MESSAGE.',
].join(' ');

export const MERGE_QUEUED_REPORTS_TOOL_DESCRIPTION = [
  'Pass your worker_id.',
  'Atomically replace two or more of your own queued reports with one; the first keeps its id and position.',
  'They must be adjacent in the Lead\'s queue and listed in queue order; otherwise nothing changes (QUEUE_CHANGED, with your latest queued reports).',
].join(' ');

function workerReportQueueIdentity(link: OrcaWorkerLink): OrcaWorkerReportQueueIdentity {
  return {
    workerId: link.workerId,
    workerSessionId: link.workerSessionId,
    leadSessionId: link.leadSessionId,
  };
}

function projectReportQueueStatus(status: OrcaWorkerReportQueueStatus) {
  return {
    lead_is_working: status.leadIsWorking,
    will_queue: status.willQueue,
    queue_paused: status.queuePaused,
    lead_queued_count: status.queuedCount,
    your_queued_reports: status.reports.map((report) => ({
      queued_message_id: report.queuedMessageId,
      position: report.position,
      content: report.content,
      consuming: report.consuming,
    })),
  };
}

/**
 * 排队回执:这条回报的编号与位置,以及 Worker 此前发出、Lead 还没读到的其他回报(只给开头一行)。
 * Worker 据此判断新旧回报是补充、替代还是无关,而不是再发一条「请忽略前面几条」。
 * 读队列失败不影响已经成立的投递,只是回执里没有这部分信息。
 */
async function describeQueuedReport(
  deps: OrcaBridgeMcpDeps,
  link: OrcaWorkerLink,
  clientId: string,
  log: Logger,
): Promise<Record<string, unknown>> {
  if (!deps.workerReportQueue) return {};
  try {
    const status = await deps.workerReportQueue.list(workerReportQueueIdentity(link));
    const own = status.reports.find((report) => report.queuedMessageId === clientId);
    return {
      queued_message_id: clientId,
      ...(own ? { queue_position: own.position } : {}),
      lead_queued_count: status.queuedCount,
      other_queued_reports: status.reports
        .filter((report) => report.queuedMessageId !== clientId)
        .map((report) => ({
          queued_message_id: report.queuedMessageId,
          position: report.position,
          starts: orcaQueuePreview(report.content),
        })),
    };
  } catch (err) {
    log.warn('read lead queue for report receipt failed', {
      workerId: link.workerId,
      leadSessionId: link.leadSessionId,
      errorName: err instanceof Error ? err.name : undefined,
    });
    return { queued_message_id: clientId };
  }
}

/** 部分兼容层把数组参数折成标量、多套一层或包成 {item};与 Lead 侧合并工具同口径自愈。 */
function coerceStringArrayArg(value: unknown): unknown {
  let candidate = value;
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const item = (candidate as { item?: unknown }).item;
    if (item === undefined) return candidate;
    candidate = item;
  }
  if (Array.isArray(candidate)) {
    return candidate.some((entry) => Array.isArray(entry)) ? candidate.flat(1) : candidate;
  }
  if (typeof candidate === 'string' && candidate.trim().length > 0) return [candidate];
  return candidate;
}

export function authorizeSendToLeadCaller(ctx: McpProviderContext):
  | { ok: true }
  | { ok: false; error: { error: string; code: 'NESTED_AGENT_NOT_ALLOWED' | 'CALLER_PROVENANCE_REQUIRED' } } {
  if (ctx.mcpCallerAttested === true && ctx.mcpCallerKind === 'root') return { ok: true };
  if (ctx.mcpCallerAttested === true && ctx.mcpCallerKind === 'descendant') {
    return {
      ok: false,
      error: {
        error: ORCA_NESTED_REPORT_ERROR_MESSAGE,
        code: ORCA_NESTED_REPORT_ERROR_CODE,
      },
    };
  }
  return {
    ok: false,
    error: {
      error: 'caller provenance is required to report directly to the lead',
      code: 'CALLER_PROVENANCE_REQUIRED',
    },
  };
}

function makeOrcaSendContext(entrypoint: string, sessionId: string, action: string): string {
  return `${entrypoint}/${sessionId}/${action}`;
}

function sanitizeOrcaSendError(err: unknown): SanitizedOrcaSendError {
  if (!(err instanceof Error)) return { errorKind: typeof err };
  const rawName = typeof err.name === 'string' ? err.name : '';
  const errorName = SAFE_ERROR_NAME_RE.test(rawName) ? rawName : 'Error';
  const rawCode = (err as { code?: unknown }).code;
  const errorCode = typeof rawCode === 'string' && SAFE_SEND_ERROR_CODES.has(rawCode)
    ? rawCode
    : undefined;
  return {
    errorName,
    ...(errorName === 'Error' && rawName !== 'Error' ? { errorKind: 'unknown' } : {}),
    ...(errorCode ? { errorCode } : {}),
    safeMessage: errorCode ?? errorName,
  };
}

function logOrcaSendNotDispatched(
  log: Logger,
  meta: OrcaSendMeta,
  reason: string,
  extra?: Record<string, unknown>,
): void {
  log.warn('orca bridge session send not dispatched', {
    kind: 'session-dispatch',
    source: meta.source,
    owner: ORCA_SEND_OWNER,
    entrypoint: meta.entrypoint,
    sessionId: meta.sessionId,
    agentKind: meta.agentKind,
    action: meta.action,
    reason,
    context: meta.context,
    workerId: meta.workerId,
    leadSessionId: meta.leadSessionId,
    workerStatus: meta.workerStatus,
    autoBridgePending: meta.autoBridgePending,
    ...extra,
  });
}

function makeOrcaDispatchToolError(
  meta: OrcaSendMeta,
  reason: Extract<SessionDispatchOutcome, { dispatched: false }>['reason'],
  extra?: Record<string, unknown>,
): OrcaToolResult {
  return text({
    error: 'session send not dispatched',
    kind: 'session-dispatch',
    source: meta.source,
    dispatched: false,
    reason,
    context: meta.context,
    worker_id: meta.workerId,
    session_id: meta.sessionId,
    lead_session_id: meta.leadSessionId,
    ...extra,
  }, true);
}

function makeOrcaRejectedToolError(
  meta: OrcaSendMeta,
  err: unknown,
  extra?: Record<string, unknown>,
): OrcaToolResult {
  const error = sanitizeOrcaSendError(err);
  return text({
    error: 'session send failed',
    kind: 'session-dispatch',
    source: meta.source,
    dispatched: false,
    reason: 'send-rejected',
    code: error.errorCode,
    context: meta.context,
    worker_id: meta.workerId,
    session_id: meta.sessionId,
    lead_session_id: meta.leadSessionId,
    ...extra,
  }, true);
}

function isHostOrcaDispatch(result: OrcaToolResult | HostOrcaDispatch | null): result is HostOrcaDispatch {
  return result !== null && typeof result === 'object' && 'hostDispatched' in result && result.hostDispatched === true;
}

async function dispatchOrcaToolMessage(input: {
  session: Session;
  message: Parameters<Session['send']>[0];
  deps?: OrcaBridgeMcpDeps;
  rawContent?: string;
  source?: 'lead' | 'worker';
  senderLabel?: string;
  delivery?: OrcaMessageDelivery;
  log: Logger;
  meta: OrcaSendMeta;
  errorExtra?: Record<string, unknown>;
  onAccepted?: () => void | Promise<void>;
  hostOnAccepted?: () => void | Promise<void>;
  hostOnAcceptedRollback?: () => void | Promise<void>;
  getLogState?: () => Pick<OrcaSendMeta, 'workerStatus' | 'autoBridgePending'>;
}): Promise<OrcaToolResult | HostOrcaDispatch | null> {
  const readMeta = () => ({
    ...input.meta,
    ...input.getLogState?.(),
  });
  if (input.deps?.dispatchInterAgentMessage && input.rawContent && input.source && input.senderLabel) {
    const result = await input.deps.dispatchInterAgentMessage({
      targetSessionId: input.session.id,
      rawContent: input.rawContent,
      source: input.source,
      senderLabel: input.senderLabel,
      workerId: input.meta.workerId,
      ...(input.delivery ? { delivery: input.delivery } : {}),
      onAccepted: input.hostOnAccepted ?? input.onAccepted,
      onAcceptedRollback: input.hostOnAcceptedRollback,
      meta: {
        source: input.meta.source,
        context: input.meta.context,
      },
    });
    if (result.ok) {
      return {
        hostDispatched: true,
        queued: result.mode === 'queued',
        steered: result.mode === 'steered',
        clientId: result.clientId,
        ...(result.steerFallbackReason ? { steerFallbackReason: result.steerFallbackReason } : {}),
      };
    }
    const meta = readMeta();
    logOrcaSendNotDispatched(input.log, meta, 'send-rejected', {
      dispatchOutcome: result.dispatchOutcome,
    });
    return makeOrcaRejectedToolError(meta, new Error('host dispatch failed'), input.errorExtra);
  }
  try {
    const result = await input.session.send(input.message, {
      planMode: false,
      onAccepted: input.onAccepted,
    });
    const meta = readMeta();
    const outcome = toSessionDispatchOutcome(result, meta.context);
    if (outcome.dispatched) return null;
    logOrcaSendNotDispatched(input.log, meta, outcome.reason);
    return makeOrcaDispatchToolError(meta, outcome.reason, input.errorExtra);
  } catch (err) {
    const meta = readMeta();
    const error = sanitizeOrcaSendError(err);
    logOrcaSendNotDispatched(input.log, meta, 'send-rejected', {
      code: error.errorCode,
      error,
    });
    return makeOrcaRejectedToolError(meta, err, input.errorExtra);
  }
}

// 导出: main 进程的 worker initial_task 派活路径需要复用同一份 lead→worker
// 消息格式 (持久化用 formatOrcaCommunicationMessage, 真正 send 到 worker
// session 用 formatAgentMessage), 才能保证 MCP 工具 + 手动 toggle 两条入口的
// 派活效果完全一致。
export function formatOrcaCommunicationMessage(
  orcaSource: 'lead' | 'worker',
  content: string,
): string {
  return JSON.stringify({ orcaSource, content });
}

/**
 * lead 来源的 workerId 是收件 worker(写进 Bridge note 供其调工具);
 * worker 来源的 workerId / workerRole 是发件 worker,写进前缀让 lead 分清是谁的回报:
 * `[From Orca Worker <role> (worker_id: <id>)]`。role 来自建 worker 时的入参,
 * 按不可信展示文本处理(单行、限长、去掉方括号以免提前闭合前缀);两者都缺时
 * 才退回 `[From Orca Worker]`。
 */
export function formatAgentMessage(
  source: 'lead' | 'worker',
  content: string,
  workerId?: string,
  workerRole?: string,
): string {
  if (source === 'lead') {
    const label = '[From Orca Lead]';
    if (workerId) {
      return `${label}\n${content}\n\n---\n(Bridge note: your worker_id for tool calls is ${workerId}.)`;
    }
    return `${label}\n${content}`;
  }
  return `${formatOrcaWorkerLabel(workerId, workerRole)}\n${content}`;
}

function formatOrcaWorkerLabel(workerId: string | undefined, workerRole: string | undefined): string {
  // 与其它来源名字同一规则(promptSafeSourceName):方括号/圆括号转全角,角色名既闭合不了
  // 前缀,也冒充不了 `(worker_id: …)`。
  const role = promptSafeSourceName(workerRole);
  const id = workerId?.replace(/[\s()[\]「」]+/g, '').slice(0, 128);
  const parts = ['From Orca Worker'];
  if (role) parts.push(role);
  if (id) parts.push(`(worker_id: ${id})`);
  return `[${parts.join(' ')}]`;
}

function captureSessionOutput(
  entry: Pick<CapturedSessionEntry, 'finalText' | 'lastEventAt' | 'status'>,
  ev: AgentEvent,
): void {
  entry.lastEventAt = Date.now();
  if (ev.type === 'status') {
    const isRunning = (ev.data as { isRunning?: unknown } | null)?.isRunning;
    // send_to_lead 之外也能从 UI 等入口开启新 turn。仅在上一轮已终止且收到前台
    // running 状态时清空；后台压缩等状态不属于新的产品 turn。
    if (
      ev.turnScope !== 'background'
      && isRunning === true
      && entry.status !== 'running'
    ) {
      entry.finalText = '';
      entry.status = 'running';
    }
    return;
  }
  if (ev.type === 'text') {
    const data = ev.data as { text?: unknown; isFinal?: unknown } | null;
    if (typeof data?.text !== 'string') return;
    entry.finalText = data.isFinal === true
      ? data.text
      : (entry.finalText + data.text).slice(-MAX_CAPTURED_TEXT);
    return;
  }
  if (ev.type === 'done') {
    const result = (ev.data as { result?: unknown } | null)?.result;
    if (typeof result === 'string' && result.length > 0) {
      entry.finalText = result;
    }
    // Agent 为保留最终 result / usage，可能在 terminal error 后继续发 done。
    // error 是更强的终态，不能被这条尾随 done 覆盖成成功。
    if (isProductTurnDoneEvent(ev) && entry.status !== 'error') entry.status = 'done';
    return;
  }
  if (isTerminalAgentErrorEvent(ev) && !isTurnContinuationBoundaryEvent(ev)) {
    entry.status = 'error';
  }
}

function attachSessionCapture(entry: CapturedSessionEntry): void {
  if (!entry.session) return;
  if (entry.captureDispose) return;
  entry.captureDispose = entry.session.onEvent((ev) => {
    entry.eventSeq += 1;
    const eventSeq = entry.eventSeq;
    const isTerminalEvent =
      isProductTurnDoneEvent(ev) ||
      (isTerminalAgentErrorEvent(ev) && !isTurnContinuationBoundaryEvent(ev));
    captureSessionOutput(entry, ev);
    if (isTerminalEvent) {
      entry.terminalEventSeq = eventSeq;
    }
  });
}


async function ensureSessionFromMeta(
  deps: OrcaBridgeMcpDeps,
  meta: OrcaPersistedSession,
  vendorOptions?: Record<string, unknown>,
): Promise<Session> {
  const maker = deps.getMaker();
  await deps.hydrateSessionRoute?.(meta.sessionId, meta.providerId ?? null);
  const active = maker.getSession(meta.sessionId);
  if (active) return active;
  // 远端 lead 重建前必须跑宿主 remote preflight (SSH 重连 / agent install /
  // 远端 MCP 注入):bridge 直调 core createSession 不经 maker-ipc, 跳过这步
  // 会让 app 重启后的首次 worker 回报 host-not-ready 或远端无协同 MCP。
  let remoteMakerMemoryEnabled = false;
  if (meta.remoteHostId) {
    const preflight = await deps.ensureRemoteSessionStart?.({
      sessionId: meta.sessionId,
      agentKind: meta.agentKind,
      remoteHostId: meta.remoteHostId,
      workingDir: meta.workingDir,
    });
    // SSH remote 的 Maker Memory 与 IPC create/send 路径同语义:开关由
    // preflight 归一化 (全局设置 backfill + stale-bridge 钳制) 后回传;
    // 老宿主 / 未注入 preflight 时保守按 false — 不得在未归一化的情况下
    // 注入 (review R6 P2:此前这里硬编码 false, 把远端 rehydrate 会话的
    // 记忆永久关死, 与已放开的其余路径分叉)。
    remoteMakerMemoryEnabled = preflight?.makerMemoryEnabled === true;
  }
  const session = await maker.createSession({
    id: meta.sessionId,
    agentKind: meta.agentKind,
    workingDir: meta.workingDir,
    model: meta.model,
    // null 表示「清除显式来源，走 Cindy 默认路由」；不能塌缩成 undefined，后者会让
    // Pi core 反查同名 BYOM provider。
    providerId: meta.providerId,
    effort: meta.effort,
    permissionMode: meta.permissionMode,
    fastMode: meta.fastMode,
    title: meta.title,
    ...(vendorOptions ? { vendorOptions } : {}),
    ...(meta.sdkSessionId ? { resumeSessionId: meta.sdkSessionId } : {}),
    // 远端 lead 在同一台 SSH 主机上重建; 本地 lead 无这两个字段。
    ...(meta.remoteHostId
      ? { remoteHostId: meta.remoteHostId, makerMemoryEnabled: remoteMakerMemoryEnabled }
      : {}),
  });
  deps.wireSession(session);
  return session;
}

function readWorkerIdentity(
  vendorOptions: Record<string, unknown> | undefined,
  workerIdParam?: string,
): { workerId?: string; workerSessionId?: string } {
  const workerId = typeof workerIdParam === 'string' && workerIdParam.trim()
    ? workerIdParam.trim()
    : typeof vendorOptions?.orcaWorkerId === 'string'
      ? vendorOptions.orcaWorkerId
      : undefined;
  const workerSessionId = typeof vendorOptions?.orcaWorkerSessionId === 'string'
    ? vendorOptions.orcaWorkerSessionId
    : undefined;
  return { workerId, workerSessionId };
}

function resolveRuntimeMcpContext(ctx: McpProviderContext): McpProviderContext {
  return ctx.getSessionContext?.() ?? ctx;
}

function readWorkerCallerSessionId(ctx: McpProviderContext): string | undefined {
  if (typeof ctx.sessionId === 'string' && ctx.sessionId.trim()) {
    return ctx.sessionId.trim();
  }
  const sessionId = ctx.vendorOptions?.orcaWorkerSessionId;
  return typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
}

async function resolveWorkerLink(
  deps: OrcaBridgeMcpDeps,
  ctx: McpProviderContext,
  workerIdParam: string | undefined,
): Promise<
  | { ok: true; link: OrcaWorkerLink }
  | { ok: false; error: Record<string, unknown> }
> {
  const store = deps.orcaTeamStore;
  if (!store) {
    return { ok: false, error: { error: 'orca workflow store unavailable' } };
  }
  const runtimeCtx = resolveRuntimeMcpContext(ctx);
  const identity = readWorkerIdentity(runtimeCtx.vendorOptions, workerIdParam);
  const callerSessionId = readWorkerCallerSessionId(runtimeCtx);
  if (runtimeCtx.vendorOptions?.orcaRole !== 'worker' || !callerSessionId) {
    return {
      ok: false,
      error: {
        error: 'not an orca worker session',
        worker_id: identity.workerId,
        detail: 'Start the worker with Orca worker vendorOptions and call from the owning worker session.',
      },
    };
  }
  const link = await store.getWorkerLink({
    workerId: identity.workerId,
    workerSessionId: identity.workerSessionId ?? callerSessionId,
  });
  if (!link) {
    return {
      ok: false,
      error: {
        error: 'orca worker mapping not found',
        worker_id: identity.workerId,
        worker_session_id: identity.workerSessionId,
      },
    };
  }
  if (identity.workerId && identity.workerId !== link.workerId) {
    return {
      ok: false,
      error: {
        error: 'worker identity mismatch',
        worker_id: identity.workerId,
        resolved_worker_id: link.workerId,
      },
    };
  }
  if (callerSessionId !== link.workerSessionId) {
    return {
      ok: false,
      error: {
        error: 'worker session mismatch',
        worker_id: link.workerId,
        worker_session_id: callerSessionId,
        resolved_worker_session_id: link.workerSessionId,
      },
    };
  }
  return { ok: true, link };
}

/** Attach to the actual runtime without starting one as a side effect of routing. */
function captureLiveSession(registry: CapturedSessionRegistry, session: Session): CapturedSessionEntry {
  const existing = registry.get(session.id);
  if (existing?.session === session && existing.captureDispose) return existing;
  existing?.captureDispose?.();
  const entry: CapturedSessionEntry = existing ?? {
    sessionId: session.id, session, status: 'idle', finalText: '',
    lastEventAt: Date.now(), eventSeq: 0, terminalEventSeq: 0,
  };
  entry.session = session;
  entry.captureDispose = undefined;
  attachSessionCapture(entry);
  if (!existing) registry.add(entry);
  return entry;
}

function prepareLeadAcceptance(entry: CapturedSessionEntry): (() => void) & { rollback: () => void } {
  const { session, status, finalText, lastEventAt, eventSeq, terminalEventSeq } = entry;
  const owner = Symbol('lead-acceptance');
  const accept = () => {
    const observedEvent = entry.eventSeq !== eventSeq || entry.status !== status
      || entry.finalText !== finalText || entry.lastEventAt !== lastEventAt;
    if (entry.terminalEventSeq !== terminalEventSeq) return;
    entry.acceptanceOwner = owner;
    if (!observedEvent || entry.finalText === finalText) entry.finalText = '';
    entry.status = 'running';
    entry.lastEventAt = Date.now();
  };
  return Object.assign(accept, { rollback: () => {
    if (entry.acceptanceOwner !== owner) return;
    delete entry.acceptanceOwner;
    // Never overwrite a newer runtime, acceptance or any actual Agent output.
    if (entry.session !== session || entry.eventSeq !== eventSeq) return;
    entry.status = status;
    entry.finalText = finalText;
    entry.lastEventAt = lastEventAt;
  } });
}

async function ensureCapturedSession(
  registry: CapturedSessionRegistry,
  deps: OrcaBridgeMcpDeps,
  meta: OrcaPersistedSession,
  vendorOptions?: Record<string, unknown>,
): Promise<CapturedSessionEntry> {
  const existing = registry.get(meta.sessionId);
  if (existing?.session) {
    // 缓存里的 session 引用可能已被 active-orca rehydrate 关闭并重建；这里检测
    // stale 引用并重新订阅 live Session，避免 bridge 继续监听已关闭实例。
    const status = existing.session.getStatus();
    if (status !== 'closed' && status !== 'error') return existing;
    existing.captureDispose?.();
    existing.captureDispose = undefined;
    existing.session = null;
  }
  const session = await ensureSessionFromMeta(deps, meta, vendorOptions);
  return captureLiveSession(registry, session);
}


// 契约锚点：归属校验与 auto-bridge settle 见 docs/dev-rules/orca-team-architecture.md「协同运行时行为契约」「坑点与不变量 #3」。
// Codex/Pi MCP HTTP bridge 从全局 ctx 注册 server 名称，所以 worker bridge 必须
// 对共享桥接可见。真正的执行边界在工具调用时 fail-closed：resolveWorkerLink 会读
// 本次调用绑定的 session ctx，并校验它确实拥有解析出的 worker link。
interface WorkerBridgeInvokeOptions {
  manageWorkerStatus?: boolean;
  reportClientId?: string;
  /** Visible turn message clientId captured on the remote Worker for source-jump navigation. */
  senderMessageClientId?: string;
  /** Host-only proof that dispatch returned a definite rejection, not an exception. */
  onReportRejected?: () => void;
}

export function createOrcaWorkerBridgeMcpProvider(deps: OrcaBridgeMcpDeps) {
  const log = deps.logger.child('mcp/orca_worker_bridge');
  const leadCaptures = new CapturedSessionRegistry();
  function defineTools(
    ctx: McpProviderContext, register: RegisterWorkerTool,
    options: WorkerBridgeInvokeOptions = {},
  ): void {
      const remoteWorkerOnly = ctx.vendorOptions?.orcaRemoteWorker === true;
      async function resolveLead(workerId?: string) {
        const resolved = await resolveWorkerLink(deps, ctx, workerId);
        if (!resolved.ok) return resolved;
        const link = resolved.link;
        const leadVendorOptions: OrcaLeadVendorOptions = {
          orcaRole: 'lead',
          orcaLeadSessionId: link.leadSessionId,
        };
        const entry = await ensureCapturedSession(
          leadCaptures,
          deps,
          link.leadSession,
          leadVendorOptions,
        );
        return { ok: true as const, link, entry };
      }

      register(
        'report_progress',
        REPORT_PROGRESS_TOOL_DESCRIPTION,
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id.'),
          summary: z.string().min(1).describe('One or two sentences: what is done so far.'),
        },
        async ({ worker_id, summary }) => {
          const authorization = authorizeSendToLeadCaller(resolveRuntimeMcpContext(ctx));
          if (!authorization.ok) return text(authorization.error, true);
          // 结构上不碰 Lead：不 resolveLead、不派发、不结算、不带问题——遥测与结论两条通道
          // 从工具层分开，send_to_lead 侧的任何进度语义都无从谈起。
          // 工厂 ctx 在共享 MCP 环境下不带 sessionId（codex 4817555372）：
          // 身份必须取自每调用的运行时会话，与授权同一来源。
          const identitySessionId = resolveRuntimeMcpContext(ctx).sessionId;
          const turnIdentity = identitySessionId
            ? deps.captureWorkerTurnIdentity?.(identitySessionId)
            : undefined;
          const workerResolved = await resolveWorkerLink(deps, ctx, worker_id);
          if (!workerResolved.ok) return text(workerResolved.error, true);
          if (!deps.recordWorkerReport) {
            return text({ error: 'progress recording unavailable on this host', worker_id }, true);
          }
          try {
            await deps.recordWorkerReport(workerResolved.link.workerSessionId, {
              state: 'progress',
              summary,
            }, turnIdentity);
          } catch (err) {
            log.warn('record worker progress failed', {
              err: err instanceof Error ? err.message : String(err),
              workerId: workerResolved.link.workerId,
            });
            return text({ error: 'failed to record progress', worker_id }, true);
          }
          return text({
            ok: true,
            recorded: 'progress',
            worker_id: workerResolved.link.workerId,
          });
        },
      );

      register(
        'send_to_lead',
        SEND_TO_LEAD_TOOL_DESCRIPTION,
        {
          message: z.string().min(1),
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id. Find it in the Bridge note at the end of the most recent lead message, or in the system prompt Identity line.'),
          delivery: z
            .enum(['queue', 'steer'])
            .optional()
            .describe('queue (default) = deliver now or queue behind the Lead\'s current turn; steer = try to enter the Lead\'s current turn.'),
          report: z
            .object({
              state: z.enum(ORCA_WORKER_SETTLING_REPORT_STATES)
                .describe('waiting = turn ended cleanly with nothing pending; ready = finished and verified; blocked = a person must answer (report.question required); failed = cannot continue; dropped = nothing for a person to act on. ' + (remoteWorkerOnly ? PROGRESS_HINT_REMOTE : PROGRESS_HINT_LOCAL)),
              question: z.string().min(1).optional()
                .describe('At most one concrete, answerable question. Required when state is blocked.'),
              summary: z.string().min(1).optional(),
              verification: z.string().min(1).optional()
                .describe('Checks actually run, or why none were run.'),
              risk: z.string().min(1).optional(),
            })
            // 旧版本只发 message：schema 层不给必填，否则升级前已在跑的成员会被
            // 校验挡在 handler 之前，整条结果交不回来。缺省时按「未带状态」送达
            // 并留一行 warn，所以「没人填」与「没有发生」仍分得开。
            .optional()
            // 五态语义只在 state 上写一次；这里不复制，避免两份说明各自漂移。
            .describe('Required in practice. The turn\'s conclusion; state carries the five settling states. Omitting it still delivers the message, but the Lead cannot tell a finished turn from one still running.'),
          silent: z
            .boolean()
            .optional()
            .describe('Optional, default false. Set true for routine/background reports whose Lead turn should stay silent (no completion alert, sound, unread dot, list bump, or Task Inbox Pending promotion) unless the Lead explicitly calls notify_current_turn or fails.'),
        },
        async ({ message, worker_id, delivery, report, silent }) => {
          // fail-closed 兜底：直连 handler 或旧运行时绕过 schema 时，progress 也绝不
          // 走派发（更不会走到远端结算），必须改走 report_progress。schema 类型已不含
          // progress，这里按运行期输入（不可信）放宽判定。
          const reportState = report?.state as OrcaWorkerReportState | undefined;
          // 旧运行时带着旧 schema（里面没有 report）时仍走自由文本，不能让它发不出回报；
          // 但要留一行痕迹：「没人填」和「没有发生」从这里分得开。
          if (!reportState) log.warn('send_to_lead without report.state', { workerId: worker_id });
          // 回执里显式带上「这次没带状态」，让 Lead 与面板能把「未带状态」和
          // 「已完成」分开；只写日志的话调用方看不到遗漏发生在哪一轮。
          const reportMissing = reportState ? {} : { report_missing: true };
          if (reportState === 'progress') {
            return text({
              error: remoteWorkerOnly ? PROGRESS_ERROR_REMOTE : PROGRESS_ERROR_LOCAL,
              worker_id,
            }, true);
          }
          if (report?.state === 'blocked' && !report.question?.trim()) {
            return text({
              error: 'a blocked report must carry one concrete question in report.question',
              worker_id,
            }, true);
          }
          // 结构化证据与问题必须跟 message 一起送达 Lead 并进入历史；只放进回执就等于没送。
          const deliveredText = report ? formatWorkerReportForLead(report, message) : message;
          const authorization = authorizeSendToLeadCaller(resolveRuntimeMcpContext(ctx));
          if (!authorization.ok) return text(authorization.error, true);
          // The host owns delivery and persistence. Resolving a recipient must
          // not bootstrap its remote Agent before the report can be retained.
          if (deps.dispatchInterAgentMessage) {
            // 工厂 ctx 在共享 MCP 环境下不带 sessionId（codex 4817555372）：
            // 身份必须取自每调用的运行时会话，与授权同一来源。
            const identitySessionId = resolveRuntimeMcpContext(ctx).sessionId;
            const turnIdentity = identitySessionId
              ? deps.captureWorkerTurnIdentity?.(identitySessionId)
              : undefined;
            const resolved = await resolveWorkerLink(deps, ctx, worker_id);
            if (!resolved.ok) { options.onReportRejected?.(); return text(resolved.error, true); }
            const { link } = resolved;
            let capture: CapturedSessionEntry | undefined;
            let markAccepted: ReturnType<typeof prepareLeadAcceptance> | undefined;
            const bindLiveLead = () => {
              const session = deps.getMaker().getSession(link.leadSessionId);
              if (session && capture?.session !== session) {
                capture = captureLiveSession(leadCaptures, session);
                markAccepted = prepareLeadAcceptance(capture);
              }
            };
            bindLiveLead();
            const finishReport = options.manageWorkerStatus === false
              ? deps.persistWorkerReportOutcome?.(link.workerSessionId, turnIdentity)
              : deps.captureLocalWorkerReport?.(link.workerSessionId, turnIdentity);
            let accepted = false;
            let reportReceipt: OrcaWorkerReportReceipt = { delivered: false };
            try {
              const result = await deps.dispatchInterAgentMessage({
                targetSessionId: link.leadSessionId, rawContent: deliveredText, source: 'worker',
                senderLabel: link.workerId, workerId: link.workerId,
                ...(options.reportClientId ? { reportClientId: options.reportClientId } : {}),
                ...(options.senderMessageClientId ? { senderMessageClientId: options.senderMessageClientId } : {}),
                ...(delivery ? { delivery } : {}),
                ...(silent === true ? { silent: true } : {}),
                onAccepted: () => { bindLiveLead(); markAccepted?.(); },
                onAcceptedRollback: () => { markAccepted?.rollback(); },
                meta: { source: 'mcp-tool', context: makeOrcaSendContext(
                  'orca_worker_bridge.send_to_lead', link.leadSessionId, 'dispatch-to-lead',
                ) },
              });
              accepted = result.ok;
              if (!result.ok) {
                const outcome = result.dispatchOutcome;
                if (outcome && typeof outcome === 'object' && 'code' in outcome && outcome.code === 'DELIVERY_UNKNOWN') {
                  // This is sufficient to stop automatic retry, but not a delivered receipt.
                  accepted = true;
                  return text({ error: 'The Lead report may have arrived. Check Lead history before sending again.',
                    code: 'DELIVERY_UNKNOWN', worker_id: link.workerId, lead_session_id: link.leadSessionId }, true);
                }
                if (result.reportRejected) options.onReportRejected?.();
                markAccepted?.rollback();
                return text({ error: 'Lead report was not accepted; the report remains with the Worker',
                  worker_id: link.workerId, lead_session_id: link.leadSessionId }, true);
              }
              // 宿主派发这条路径是桌面实际走的入口；回执不带 report 会让结算端把它
              // 当成旧自由文本回报，latestReport 与结论状态映射全部丢失。
              reportReceipt = result.mode === 'queued'
                ? { delivered: false, queuedMessageId: result.clientId, ...(report ? { report } : {}) }
                : { delivered: true, ...(report ? { report } : {}) };
              return text({ ok: true,
                ...reportMissing,
                ...(result.mode === 'queued' ? { queued: true } : {}),
                ...(result.mode === 'steered' ? { steered: true } : {}),
                ...(silent === true ? { silent: true } : {}),
                ...(result.mode === 'queued' && result.steerFallbackReason
                  ? { steer_fallback_reason: result.steerFallbackReason } : {}),
                ...(result.mode === 'queued'
                  ? await describeQueuedReport(deps, link, result.clientId, log)
                  : {}),
                worker_id: link.workerId, lead_session_id: link.leadSessionId,
              });
            } catch {
              markAccepted?.rollback();
              return text({ error: 'Lead report could not be retained; keep the result in this Worker task',
                code: 'REPORT_NOT_ACCEPTED', worker_id: link.workerId, lead_session_id: link.leadSessionId }, true);
            } finally { await finishReport?.(accepted, reportReceipt); }
          }
          // 工厂 ctx 在共享 MCP 环境下不带 sessionId（codex 4817555372）：
          // 身份必须取自每调用的运行时会话，与授权同一来源。
          const identitySessionId = resolveRuntimeMcpContext(ctx).sessionId;
          const turnIdentity = identitySessionId
            ? deps.captureWorkerTurnIdentity?.(identitySessionId)
            : undefined;
          const resolved = await resolveLead(worker_id);
          if (!resolved.ok) return text(resolved.error, true);
          const { link, entry } = resolved;
          if (!entry.session) {
            return text({
              error: 'lead session is not running',
              lead_session_id: link.leadSessionId,
            }, true);
          }
          const liveEntry = entry as CapturedSessionEntry & { session: Session };
          const previousStatus = liveEntry.status;
          const previousFinalText = liveEntry.finalText;
          const previousLastEventAt = liveEntry.lastEventAt;
          const markLeadDispatchAccepted = prepareLeadAcceptance(liveEntry);
          // Reporting settles the obligation, not the turn. The Host retains its captured
          // identity until the product terminal; execution-device settlement stays separate.
          const finishReport = options.manageWorkerStatus === false
            ? deps.persistWorkerReportOutcome?.(link.workerSessionId, turnIdentity)
            : deps.captureLocalWorkerReport?.(link.workerSessionId, turnIdentity);
          let reportAccepted = false;
          // Queued reports settle the obligation too, but have not reached the Lead yet.
          let reportReceipt: OrcaWorkerReportReceipt = { delivered: false };
          try {
            const dispatchError = await dispatchOrcaToolMessage({
              session: liveEntry.session,
              // 宿主派发路径(dispatchInterAgentMessage)会按 workerId 反查 role 再包前缀;
              // 这里是无宿主派发时的直发兜底,link 上没有 role,只带 worker_id。
              message: { type: 'user', content: formatAgentMessage('worker', deliveredText, link.workerId) },
              deps,
              rawContent: deliveredText,
              source: 'worker',
              senderLabel: link.workerId,
              ...(delivery ? { delivery } : {}),
              log,
              meta: {
                source: 'mcp-tool',
                entrypoint: 'orca_worker_bridge.send_to_lead',
                sessionId: link.leadSessionId,
                agentKind: link.leadSession.agentKind,
                action: 'dispatch-to-lead',
                context: makeOrcaSendContext(
                  'orca_worker_bridge.send_to_lead',
                  link.leadSessionId,
                  'dispatch-to-lead',
                ),
                workerId: link.workerId,
                leadSessionId: link.leadSessionId,
              },
              getLogState: () => ({
                workerStatus: liveEntry.status,
                // 自动回报 pending 由 Host 管理；保留既有诊断字段。
                autoBridgePending: false,
              }),
              onAccepted: markLeadDispatchAccepted,
              hostOnAccepted: () => {
                markLeadDispatchAccepted();
              },
            });
            if (isHostOrcaDispatch(dispatchError)) {
              // Host acceptance includes direct, queued and same-turn steered delivery.
              reportAccepted = true;
              reportReceipt = dispatchError.queued
                ? { delivered: false, queuedMessageId: dispatchError.clientId, ...(report ? { report } : {}) }
                : { delivered: true, ...(report ? { report } : {}) };
              return text({
                ok: true,
                ...reportMissing,
                ...(dispatchError.steered ? { steered: true } : {}),
                ...(dispatchError.queued ? { queued: true } : {}),
                ...(dispatchError.queued && dispatchError.steerFallbackReason
                  ? { steer_fallback_reason: dispatchError.steerFallbackReason }
                  : {}),
                ...(dispatchError.queued
                  ? await describeQueuedReport(deps, link, dispatchError.clientId, log)
                  : {}),
                worker_id: link.workerId,
                lead_session_id: link.leadSessionId,
              });
            }
            if (dispatchError) {
              liveEntry.status = previousStatus;
              liveEntry.finalText = previousFinalText;
              liveEntry.lastEventAt = previousLastEventAt;
              return dispatchError;
            }
            markLeadDispatchAccepted();
            await deps.persistUserMessage(link.leadSessionId, {
              clientId: randomUUID(),
              content: formatOrcaCommunicationMessage('worker', deliveredText),
            }).catch((err) => {
              log.warn('persist lead message failed', {
                err: String(err),
                workerId: link.workerId,
                leadSessionId: link.leadSessionId,
              });
            });
            reportAccepted = true;
            reportReceipt = { delivered: true, ...(report ? { report } : {}) };
            return text({
              ok: true,
              ...reportMissing,
              worker_id: link.workerId,
              lead_session_id: link.leadSessionId,
            });
          } finally {
            await finishReport?.(reportAccepted, reportReceipt);
          }
        },
      );

      register(
        'read_lead_history',
        'Read user/assistant transcript rows from your owning Lead without waking or modifying the Lead. Use only when an [Orca UI Assignment] depends on Lead context. You MUST pass your worker_id.',
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id.'),
          from_ms: z
            .number()
            .int()
            .nonnegative()
            .optional()
            .describe('Optional inclusive Unix-ms lower bound, such as the UI assignment snapshot_before_ms.'),
          limit: z.number().int().min(1).max(200).default(100),
          order: z.enum(['asc', 'desc']).optional()
            .describe('Read earliest (asc, default) or latest (desc) first. A response without order uses asc. Keep the same order when following next_cursor.'),
          cursor: z
            .object({
              created_at_ms: z.number().int().nonnegative(),
              id: z.string().min(1),
              rowid: z.number().int().positive().optional(),
            })
            .optional()
            .describe('next_cursor from the previous page.'),
        },
        async ({ worker_id, from_ms, limit, cursor, order }) => {
          const resolved = await resolveWorkerLink(deps, ctx, worker_id);
          if (!resolved.ok) return text(resolved.error, true);
          if (!deps.readLeadHistory) {
            return text({ error: 'lead history unavailable' }, true);
          }
          let page: OrcaLeadHistoryPage;
          try {
            page = await deps.readLeadHistory({
              leadSessionId: resolved.link.leadSessionId,
              fromMs: from_ms ?? null,
              limit,
              order: order ?? 'asc',
              cursor: cursor
                ? {
                    createdAt: cursor.created_at_ms,
                    id: cursor.id,
                    ...(cursor.rowid !== undefined ? { rowid: cursor.rowid } : {}),
                  }
                : null,
            });
          } catch (err) {
            log.warn('read lead history failed', {
              workerId: resolved.link.workerId,
              leadSessionId: resolved.link.leadSessionId,
              errorName: err instanceof Error ? err.name : undefined,
            });
            return text({ error: 'lead history read failed' }, true);
          }
          return text({
            worker_id: resolved.link.workerId,
            lead_session_id: resolved.link.leadSessionId,
            ...(order ? { order } : {}),
            messages: page.items.map((item) => ({
              id: item.id,
              role: item.role,
              content: item.content,
              agent_meta: item.agentMeta,
              created_at_ms: item.createdAt,
            })),
            has_more: page.hasMore,
            next_cursor: page.nextCursor
              ? {
                  created_at_ms: page.nextCursor.createdAt,
                  id: page.nextCursor.id,
                  ...(page.nextCursor.rowid !== undefined
                    ? { rowid: page.nextCursor.rowid }
                    : {}),
                }
              : null,
          });
        },
      );

      register(
        'read_lead',
        'You MUST pass your worker_id (see the Bridge note at the end of the most recent lead message). Read captured output from the lead session.',
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id. Find it in the Bridge note at the end of the most recent lead message, or in the system prompt Identity line.'),
        },
        async ({ worker_id }) => {
          const resolved = await resolveLead(worker_id);
          if (!resolved.ok) return text(resolved.error, true);
          const { link, entry } = resolved;
          return text({
            worker_id: link.workerId,
            lead_session_id: link.leadSessionId,
            status: entry.status,
            session_status: entry.session?.getStatus() ?? 'not_running',
            idle_ms: Date.now() - entry.lastEventAt,
            result: entry.finalText,
          });
        },
      );

      register(
        'lead_status',
        'You MUST pass your worker_id (see the Bridge note at the end of the most recent lead message). Check the lead session state.',
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id. Find it in the Bridge note at the end of the most recent lead message, or in the system prompt Identity line.'),
        },
        async ({ worker_id }) => {
          const resolved = await resolveLead(worker_id);
          if (!resolved.ok) return text(resolved.error, true);
          const { link, entry } = resolved;
          return text({
            worker_id: link.workerId,
            lead_session_id: link.leadSessionId,
            status: entry.status,
            session_status: entry.session?.getStatus() ?? 'not_running',
            idle_ms: Date.now() - entry.lastEventAt,
          });
        },
      );

      // Worker 管理自己排在 Lead 队列里的回报。四个工具都只认 resolveWorkerLink 核实出的
      // Worker 身份;宿主侧再按消息的发送方会话把关,其他发送方的条目既不可见也不可改。
      async function resolveReportQueue(workerId: string, opts: { mutates?: boolean } = {}) {
        // 改写、撤回、合并会改变 Lead 读到的内容,与 send_to_lead 同样只允许 Worker 本体调用;
        // 子代理的发现要先回到 Worker,不能绕过去直接改 Worker 的回报。
        if (opts.mutates) {
          const authorization = authorizeSendToLeadCaller(resolveRuntimeMcpContext(ctx));
          if (!authorization.ok) return { ok: false as const, error: authorization.error };
        }
        const resolved = await resolveWorkerLink(deps, ctx, workerId);
        if (!resolved.ok) return resolved;
        if (!deps.workerReportQueue) {
          return { ok: false as const, error: { error: 'lead queue control unavailable' } };
        }
        return {
          ok: true as const,
          queue: deps.workerReportQueue,
          identity: workerReportQueueIdentity(resolved.link),
        };
      }

      register(
        'get_lead_queue_status',
        GET_LEAD_QUEUE_STATUS_TOOL_DESCRIPTION,
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id.'),
        },
        async ({ worker_id }) => {
          const resolved = await resolveReportQueue(worker_id);
          if (!resolved.ok) return text(resolved.error, true);
          const status = await resolved.queue.list(resolved.identity);
          return text({
            worker_id: resolved.identity.workerId,
            lead_session_id: resolved.identity.leadSessionId,
            ...projectReportQueueStatus(status),
          });
        },
      );

      register(
        'update_queued_report',
        UPDATE_QUEUED_REPORT_TOOL_DESCRIPTION,
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id.'),
          queued_message_id: z.string().min(1).describe('From a queued send_to_lead reply or get_lead_queue_status.'),
          message: z.string().min(1).describe('The complete replacement text.'),
        },
        async ({ worker_id, queued_message_id, message }) => {
          const resolved = await resolveReportQueue(worker_id, { mutates: true });
          if (!resolved.ok) return text(resolved.error, true);
          const result = await resolved.queue.update({
            ...resolved.identity,
            queuedMessageId: queued_message_id,
            message,
          });
          if (!result.ok) return text({ error: result.message, code: result.errorCode }, true);
          return text({ ok: true, queued_message_id: result.queuedMessageId });
        },
      );

      register(
        'cancel_queued_report',
        CANCEL_QUEUED_REPORT_TOOL_DESCRIPTION,
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id.'),
          queued_message_id: z.string().min(1).describe('From a queued send_to_lead reply or get_lead_queue_status.'),
        },
        async ({ worker_id, queued_message_id }) => {
          const resolved = await resolveReportQueue(worker_id, { mutates: true });
          if (!resolved.ok) return text(resolved.error, true);
          const result = await resolved.queue.cancel({
            ...resolved.identity,
            queuedMessageId: queued_message_id,
          });
          if (!result.ok) return text({ error: result.message, code: result.errorCode }, true);
          return text({ ok: true, queued_message_id: result.queuedMessageId });
        },
      );

      register(
        'merge_queued_reports',
        MERGE_QUEUED_REPORTS_TOOL_DESCRIPTION,
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id.'),
          queued_message_ids: z
            .preprocess(coerceStringArrayArg, z.array(z.string().min(1)).min(2))
            .describe('At least two ids in queue order, as a flat string array such as ["id_a", "id_b"].'),
          message: z.string().min(1).describe('The complete text of the merged report.'),
        },
        async ({ worker_id, queued_message_ids, message }) => {
          const resolved = await resolveReportQueue(worker_id, { mutates: true });
          if (!resolved.ok) return text(resolved.error, true);
          const result = await resolved.queue.merge({
            ...resolved.identity,
            queuedMessageIds: queued_message_ids,
            message,
          });
          if (!result.ok) {
            return text({
              error: result.message,
              code: result.errorCode,
              ...(result.status ? projectReportQueueStatus(result.status) : {}),
            }, true);
          }
          return text({
            ok: true,
            queued_message_id: result.queuedMessageId,
            merged_count: queued_message_ids.length,
            ...projectReportQueueStatus(result.status),
          });
        },
      );

  }

  const registerRoutedTools = (
    ctx: McpProviderContext, register: RegisterWorkerTool,
    options: WorkerBridgeInvokeOptions = {},
  ) => {
    // 远程 Worker 只注册白名单工具的 schema：其余工具在本通道必然
    // REMOTE_WORKER_NOT_SUPPORTED，不注册以免描述诱导出必然失败的调用。
    const remoteWorkerOnly = ctx.vendorOptions?.orcaRemoteWorker === true;
    defineTools(ctx, (name, description, shape, handler) => {
      if (remoteWorkerOnly && !REMOTE_WORKER_SERVED_TOOLS.has(name)) return;
      register(name, description, shape, async (args) => {
        const runtime = resolveRuntimeMcpContext(ctx);
        if (ROOT_ONLY_WORKER_TOOLS.has(name)) {
          const authorization = authorizeSendToLeadCaller(runtime);
          if (!authorization.ok) { options.onReportRejected?.(); return text(authorization.error, true); }
        }
        const forwarded = await deps.forwardRemoteWorkerTool?.(runtime, name, args);
        return forwarded ?? handler(args);
      });
    }, options);
  };
  const enabled = (ctx: McpProviderContext) =>
    ctx.vendorOptions?.orcaRole === 'worker'
    || ctx.vendorOptions?.orcaRemoteWorker === true
    || ctx.agentKind === 'codex'
    // Claude also has this accessor on ordinary per-session contexts; it is not a role.
    || (ctx.agentKind === 'pi' && typeof ctx.getSessionContext === 'function');

  return {
    name: 'orca_worker_bridge',
    /** Rebind a restored report only at the real Lead acceptance boundary. */
    prepareLeadReportAcceptance(sessionId: string) {
      const session = deps.getMaker().getSession(sessionId);
      if (!session) return undefined;
      const accepted = prepareLeadAcceptance(captureLiveSession(leadCaptures, session));
      return { accepted, rollback: accepted.rollback };
    },
    isEnabled: enabled,
    toClaudeSdkConfig: (ctx: McpProviderContext) => {
      if (!enabled(ctx)) return null;
      const server = new McpServer({ name: 'orca_worker_bridge', version: '0.1.0' });
      registerRoutedTools(ctx, (name, description, shape, handler) => {
        // MCP validates the shape before calling this handler; direct Host invocation below
        // validates explicitly. Erase only the SDK's generic zod-v3/v4 compatibility wrapper.
        server.tool<z.ZodRawShape>(name, description, shape, async args => handler(args as z.output<z.ZodObject<typeof shape>>));
      });
      return { type: 'sdk' as const, name: 'orca_worker_bridge', instance: server };
    },
    /** Same handlers and schemas as MCP, after the Host attests a remote Worker link. */
    async invokeTool(
      ctx: McpProviderContext, tool: string, args: Record<string, unknown>,
      options: WorkerBridgeInvokeOptions = {},
    ): Promise<OrcaToolResult> {
      let invoke: (() => Promise<OrcaToolResult>) | undefined;
      registerRoutedTools(ctx, (name, _description, shape, handler) => {
        if (name !== tool) return;
        // report 本身可选（旧版本只发 message），所以这里不需要再按来源放宽：
        // 缺字段时的「未带状态」语义由 handler 统一处理。
        const parsed = z.object(shape).parse(args) as z.output<z.ZodObject<typeof shape>>;
        invoke = () => handler(parsed);
      }, options);
      if (!invoke) return text({ error: 'unknown worker bridge tool' }, true);
      return invoke();
    },
  } satisfies McpProvider & {
    prepareLeadReportAcceptance(sessionId: string): {
      accepted: () => void; rollback: () => void;
    } | undefined;
    invokeTool(
      ctx: McpProviderContext, tool: string, args: Record<string, unknown>,
      options?: WorkerBridgeInvokeOptions,
    ): Promise<OrcaToolResult>;
  };
}
