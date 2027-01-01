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
const CAPTURED_TEXT_COMPACT_THRESHOLD = MAX_CAPTURED_TEXT * 2;
const MAX_CAPTURED_SESSIONS = 256;

export type OrcaWorkerStatus = 'idle' | 'running' | 'done' | 'error';

export interface OrcaPersistedSession {
  sessionId: string;
  agentKind: AgentKind;
  workingDir: string;
  model: string;
  providerId?: string | null;
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
  permissionMode?: 'ask' | 'auto' | 'bypassPermissions' | 'acceptEdits' | 'plan' | 'default';
  fastMode?: boolean | 'ultrafast';
  sdkSessionId?: string;
  title?: string;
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

function sliceTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) {
    start += 1;
  }
  return text.slice(start);
}

class CapturedTextBuffer {
  private chunks: string[] = [];
  private head = 0;
  private totalChars = 0;
  private materialized: string | null = '';

  append(chunk: string): void {
    if (chunk.length === 0) return;
    if (chunk.length >= MAX_CAPTURED_TEXT) {
      this.set(chunk);
      return;
    }
    this.materialized = null;
    this.chunks.push(chunk);
    this.totalChars += chunk.length;
    if (this.totalChars > CAPTURED_TEXT_COMPACT_THRESHOLD) {
      this.trimExcess();
    }
  }

  set(text: string): void {
    const capped = sliceTail(text, MAX_CAPTURED_TEXT);
    this.chunks = capped.length > 0 ? [capped] : [];
    this.head = 0;
    this.totalChars = capped.length;
    this.materialized = capped;
  }

  clear(): void {
    this.chunks.length = 0;
    this.head = 0;
    this.totalChars = 0;
    this.materialized = '';
  }

  read(): string {
    if (this.materialized !== null) return this.materialized;
    if (this.totalChars === 0) {
      this.materialized = '';
      return '';
    }
    this.trimExcess();
    const joined = this.head === 0 ? this.chunks.join('') : this.chunks.slice(this.head).join('');
    const capped = sliceTail(joined, MAX_CAPTURED_TEXT);
    this.chunks = capped.length > 0 ? [capped] : [];
    this.head = 0;
    this.totalChars = capped.length;
    this.materialized = capped;
    return capped;
  }

  private trimExcess(): void {
    while (
      this.head < this.chunks.length
      && this.totalChars - this.chunks[this.head].length >= MAX_CAPTURED_TEXT
    ) {
      this.totalChars -= this.chunks[this.head].length;
      this.chunks[this.head] = '';
      this.head += 1;
    }
    if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }
}

interface CapturedSessionEntry {
  sessionId: string;
  session: Session | null;
  status: OrcaWorkerStatus;
  finalText: string;
  textBuffer: CapturedTextBuffer;
  lastEventAt: number;
  eventSeq: number;
  terminalEventSeq: number;
  captureDispose?: () => void;
  statusDispose?: () => void;
  acceptanceOwner?: symbol;
}

function createCapturedSessionEntry(session: Session): CapturedSessionEntry {
  const textBuffer = new CapturedTextBuffer();
  return {
    sessionId: session.id,
    session,
    status: 'idle',
    textBuffer,
    get finalText() {
      return textBuffer.read();
    },
    set finalText(value: string) {
      textBuffer.set(value);
    },
    lastEventAt: Date.now(),
    eventSeq: 0,
    terminalEventSeq: 0,
  };
}

function detachSessionCapture(entry: CapturedSessionEntry): void {
  const captureDispose = entry.captureDispose;
  const statusDispose = entry.statusDispose;
  entry.captureDispose = undefined;
  entry.statusDispose = undefined;
  try { captureDispose?.(); } catch { }
  try { statusDispose?.(); } catch { }
}

class CapturedSessionRegistry {
  private readonly sessions = new Map<string, CapturedSessionEntry>();

  get(sessionId: string): CapturedSessionEntry | null {
    const entry = this.sessions.get(sessionId) ?? null;
    if (entry) {
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  add(entry: CapturedSessionEntry): void {
    this.sessions.delete(entry.sessionId);
    this.sessions.set(entry.sessionId, entry);
    while (this.sessions.size > MAX_CAPTURED_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined || oldestKey === entry.sessionId) break;
      const evicted = this.sessions.get(oldestKey);
      this.sessions.delete(oldestKey);
      if (evicted) {
        detachSessionCapture(evicted);
        evicted.session = null;
        evicted.textBuffer.clear();
      }
    }
  }

  delete(sessionId: string, expectedEntry?: CapturedSessionEntry): void {
    const current = this.sessions.get(sessionId);
    if (!current || (expectedEntry && current !== expectedEntry)) return;
    this.sessions.delete(sessionId);
    detachSessionCapture(current);
    current.session = null;
    current.textBuffer.clear();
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
  withInputAttempt?<T>(run: () => Promise<T>): Promise<T>;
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
  ensureRemoteSessionStart?: (params: {
    sessionId: string;
    agentKind: AgentKind;
    remoteHostId: string;
    workingDir: string;
  }) => Promise<void | {
    makerMemoryEnabled?: boolean;
  }>;
  orcaTeamStore?: OrcaTeamStore;
  captureLocalWorkerReport?: (
    sessionId: string,
  ) => (accepted: boolean, receipt?: OrcaWorkerReportReceipt) => Promise<void>;
  workerReportQueue?: OrcaWorkerReportQueueBridge;
  readLeadHistory?: (params: {
    leadSessionId: string;
    fromMs: number | null;
    limit: number;
    cursor: OrcaLeadHistoryCursor | null;
    order: 'asc' | 'desc';
  }) => Promise<OrcaLeadHistoryPage>;
  readLeadReport?: (params: {
    leadSessionId: string;
    reportId: string;
    offset: number;
  }) => Promise<Record<string, unknown> | null>;
  dispatchInterAgentMessage?: (params: {
    targetSessionId: string;
    rawContent: string;
    source: 'lead' | 'worker';
    senderLabel: string;
    workerId?: string;
    reportClientId?: string;
    senderMessageClientId?: string;
    delivery?: OrcaMessageDelivery;
    silent?: boolean;
    reportSummary?: string;
    reportOutcome?: 'done' | 'failed' | 'blocked';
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
    steerFallbackReason?: OrcaSteerFallbackReason;
  } | {
    ok: false;
    reportRejected?: true;
    dispatchOutcome?: unknown;
  }>;
}

export type OrcaMessageDelivery = 'queue' | 'steer';

export interface OrcaWorkerReportReceipt {
  delivered: boolean;
  queuedMessageId?: string;
}

export interface OrcaWorkerReportQueueIdentity {
  workerId: string;
  workerSessionId: string;
  leadSessionId: string;
}

export interface OrcaWorkerQueuedReport {
  queuedMessageId: string;
  position: number;
  content: string;
  consuming: boolean;
}

export interface OrcaWorkerReportQueueStatus {
  leadIsWorking: boolean;
  willQueue: boolean;
  queuePaused: boolean;
  queuedCount: number;
  reports: OrcaWorkerQueuedReport[];
}

type OrcaWorkerReportQueueFailure = {
  ok: false;
  errorCode: string;
  message: string;
  status?: OrcaWorkerReportQueueStatus;
};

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
const ROOT_ONLY_WORKER_TOOLS: ReadonlySet<string> = new Set([
  'send_to_lead',
  'update_queued_report',
  'cancel_queued_report',
  'merge_queued_reports',
]);
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const SAFE_SEND_ERROR_CODES = new Set(['SESSION_RUNNING']);

export const SEND_TO_LEAD_TOOL_DESCRIPTION = [
  'Pass the worker_id from the latest Lead message.',
  'This tool is the assigned Orca Worker\'s direct reporting channel to the Lead.',
  'Native subagents are internal helpers, so they return findings to the Worker instead of calling this tool.',
  'Call once per turn, only with the final report or one blocking question.',
  'After a question, stop and wait for send_to_worker.',
  'Combine all results; do not send progress, partial findings, or same-turn corrections.',
  'If the Lead is blocked waiting on this report, delivery=steer delivers it into the Lead\'s current turn; otherwise keep the default.',
].join(' ');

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

export function formatOrcaCommunicationMessage(
  orcaSource: 'lead' | 'worker',
  content: string,
): string {
  return JSON.stringify({ orcaSource, content });
}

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
  const role = promptSafeSourceName(workerRole);
  const id = workerId?.replace(/[\s()[\]「」]+/g, '').slice(0, 128);
  const parts = ['From Orca Worker'];
  if (role) parts.push(role);
  if (id) parts.push(`(worker_id: ${id})`);
  return `[${parts.join(' ')}]`;
}

function captureSessionOutput(
  entry: Pick<CapturedSessionEntry, 'textBuffer' | 'lastEventAt' | 'status'>,
  ev: AgentEvent,
): void {
  entry.lastEventAt = Date.now();
  if (ev.type === 'status') {
    const isRunning = (ev.data as { isRunning?: unknown } | null)?.isRunning;
    if (
      ev.turnScope !== 'background'
      && isRunning === true
      && entry.status !== 'running'
    ) {
      entry.textBuffer.clear();
      entry.status = 'running';
    }
    return;
  }
  if (ev.type === 'text') {
    const data = ev.data as { text?: unknown; isFinal?: unknown } | null;
    if (typeof data?.text !== 'string') return;
    if (data.isFinal === true) {
      entry.textBuffer.set(data.text);
    } else {
      entry.textBuffer.append(data.text);
    }
    return;
  }
  if (ev.type === 'done') {
    const result = (ev.data as { result?: unknown } | null)?.result;
    if (typeof result === 'string' && result.length > 0) {
      entry.textBuffer.set(result);
    }
    if (isProductTurnDoneEvent(ev) && entry.status !== 'error') entry.status = 'done';
    return;
  }
  if (isTerminalAgentErrorEvent(ev) && !isTurnContinuationBoundaryEvent(ev)) {
    entry.status = 'error';
  }
}

function attachSessionCapture(
  registry: CapturedSessionRegistry,
  entry: CapturedSessionEntry,
): void {
  const session = entry.session;
  if (!session) return;
  if (entry.captureDispose) return;
  entry.captureDispose = session.onEvent((ev) => {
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
  if (typeof session.onStatusChange === 'function') {
    entry.statusDispose = session.onStatusChange((status) => {
      if (status !== 'closed') return;
      if (entry.session !== session) return;
      registry.delete(entry.sessionId, entry);
    });
  }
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
  let remoteMakerMemoryEnabled = false;
  if (meta.remoteHostId) {
    const preflight = await deps.ensureRemoteSessionStart?.({
      sessionId: meta.sessionId,
      agentKind: meta.agentKind,
      remoteHostId: meta.remoteHostId,
      workingDir: meta.workingDir,
    });
    remoteMakerMemoryEnabled = preflight?.makerMemoryEnabled === true;
  }
  const session = await maker.createSession({
    id: meta.sessionId,
    agentKind: meta.agentKind,
    workingDir: meta.workingDir,
    model: meta.model,
    providerId: meta.providerId,
    effort: meta.effort,
    permissionMode: meta.permissionMode,
    fastMode: meta.fastMode,
    title: meta.title,
    ...(vendorOptions ? { vendorOptions } : {}),
    ...(meta.sdkSessionId ? { resumeSessionId: meta.sdkSessionId } : {}),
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

function captureLiveSession(registry: CapturedSessionRegistry, session: Session): CapturedSessionEntry {
  const existing = registry.get(session.id);
  if (session.getStatus() === 'closed') {
    if (existing) registry.delete(session.id, existing);
    const closedEntry = createCapturedSessionEntry(session);
    closedEntry.session = null;
    return closedEntry;
  }
  if (existing?.session === session && existing.captureDispose) return existing;
  if (existing) detachSessionCapture(existing);
  const entry: CapturedSessionEntry = existing ?? createCapturedSessionEntry(session);
  entry.session = session;
  attachSessionCapture(registry, entry);
  registry.add(entry);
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
    const status = existing.session.getStatus();
    if (status !== 'closed' && status !== 'error') return existing;
    detachSessionCapture(existing);
    existing.session = null;
  }
  const session = await ensureSessionFromMeta(deps, meta, vendorOptions);
  return captureLiveSession(registry, session);
}


interface WorkerBridgeInvokeOptions {
  manageWorkerStatus?: boolean;
  reportClientId?: string;
  senderMessageClientId?: string;
  onReportRejected?: () => void;
}

export function createOrcaWorkerBridgeMcpProvider(deps: OrcaBridgeMcpDeps) {
  const log = deps.logger.child('mcp/orca_worker_bridge');
  const leadCaptures = new CapturedSessionRegistry();
  function defineTools(
    ctx: McpProviderContext, register: RegisterWorkerTool,
    options: WorkerBridgeInvokeOptions = {},
  ): void {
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
        'send_to_lead',
        SEND_TO_LEAD_TOOL_DESCRIPTION,
        {
          message: z.string().min(1),
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id. Find it in the Bridge note at the end of the most recent lead message, or in the system prompt Identity line.'),
          delivery: z
            .enum(['queue', 'steer'])
            .optional()
            .describe('queue (default) = deliver now or queue behind the Lead\'s current turn; steer = try to enter the Lead\'s current turn.'),
          silent: z
            .boolean()
            .optional()
            .describe('Optional, default false. Set true for routine/background reports whose Lead turn should stay silent (no completion alert, sound, unread dot, list bump, or Task Inbox Pending promotion) unless the Lead explicitly calls notify_current_turn or fails.'),
          summary: z.string().max(600).optional()
            .describe('Optional 2-3 line conclusion. Reports over 1000 chars reach the Lead model as a notice with this summary; it reads the full text by report_id only when needed.'),
          outcome: z.enum(['done', 'failed', 'blocked']).optional(),
        },
        async ({ message, worker_id, delivery, silent, summary, outcome }) => {
          const authorization = authorizeSendToLeadCaller(resolveRuntimeMcpContext(ctx));
          if (!authorization.ok) return text(authorization.error, true);
          if (deps.dispatchInterAgentMessage) {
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
            const finishReport = options.manageWorkerStatus !== false
              ? deps.captureLocalWorkerReport?.(link.workerSessionId) : undefined;
            let accepted = false;
            let reportReceipt: OrcaWorkerReportReceipt = { delivered: false };
            try {
              const result = await deps.dispatchInterAgentMessage({
                targetSessionId: link.leadSessionId, rawContent: message, source: 'worker',
                senderLabel: link.workerId, workerId: link.workerId,
                ...(options.reportClientId ? { reportClientId: options.reportClientId } : {}),
                ...(options.senderMessageClientId ? { senderMessageClientId: options.senderMessageClientId } : {}),
                ...(delivery ? { delivery } : {}),
                ...(silent === true ? { silent: true } : {}),
                ...(summary ? { reportSummary: summary } : {}),
                ...(outcome ? { reportOutcome: outcome } : {}),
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
                  accepted = true;
                  return text({ error: 'The Lead report may have arrived. Check Lead history before sending again.',
                    code: 'DELIVERY_UNKNOWN', worker_id: link.workerId, lead_session_id: link.leadSessionId }, true);
                }
                if (result.reportRejected) options.onReportRejected?.();
                markAccepted?.rollback();
                return text({ error: 'Lead report was not accepted; the report remains with the Worker',
                  worker_id: link.workerId, lead_session_id: link.leadSessionId }, true);
              }
              reportReceipt = result.mode === 'queued'
                ? { delivered: false, queuedMessageId: result.clientId }
                : { delivered: true };
              return text({ ok: true,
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
          const finishReport = options.manageWorkerStatus !== false
            ? deps.captureLocalWorkerReport?.(link.workerSessionId)
            : undefined;
          let reportAccepted = false;
          let reportReceipt: OrcaWorkerReportReceipt = { delivered: false };
          try {
            const dispatchError = await dispatchOrcaToolMessage({
              session: liveEntry.session,
              message: { type: 'user', content: formatAgentMessage('worker', message, link.workerId) },
              deps,
              rawContent: message,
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
                autoBridgePending: false,
              }),
              onAccepted: markLeadDispatchAccepted,
              hostOnAccepted: () => {
                markLeadDispatchAccepted();
              },
            });
            if (isHostOrcaDispatch(dispatchError)) {
              reportAccepted = true;
              reportReceipt = dispatchError.queued
                ? { delivered: false, queuedMessageId: dispatchError.clientId }
                : { delivered: true };
              return text({
                ok: true,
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
              content: formatOrcaCommunicationMessage('worker', message),
            }).catch((err) => {
              log.warn('persist lead message failed', {
                err: String(err),
                workerId: link.workerId,
                leadSessionId: link.leadSessionId,
              });
            });
            reportAccepted = true;
            reportReceipt = { delivered: true };
            return text({
              ok: true,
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
        'Read user/assistant transcript rows from your owning Lead without waking or modifying the Lead. Use only when an [Orca UI Assignment] depends on Lead context, or pass report_id to read one teammate report the Lead cited. You MUST pass your worker_id.',
        {
          worker_id: z.string().min(1).describe('Required. Your assigned worker_id.'),
          report_id: z.string().trim().min(1).max(256).optional()
            .describe('Read only this report (full text, paged by offset) instead of transcript rows.'),
          offset: z.number().int().nonnegative().optional().describe('With report_id: next_offset from the previous page.'),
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
        async ({ worker_id, report_id, offset, from_ms, limit, cursor, order }) => {
          const resolved = await resolveWorkerLink(deps, ctx, worker_id);
          if (!resolved.ok) return text(resolved.error, true);
          const trimmedReportId = report_id?.trim() ?? '';
          if (trimmedReportId) {
            if (!deps.readLeadReport) return text({ error: 'report reading unavailable' }, true);
            try {
              const page = await deps.readLeadReport({
                leadSessionId: resolved.link.leadSessionId, reportId: trimmedReportId, offset: offset ?? 0,
              });
              return page
                ? text({ worker_id: resolved.link.workerId, ...page })
                : text({ error: 'report not found in your Lead', report_id: trimmedReportId }, true);
            } catch {
              return text({ error: 'report read failed', report_id: trimmedReportId }, true);
            }
          }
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

      async function resolveReportQueue(workerId: string, opts: { mutates?: boolean } = {}) {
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
    defineTools(ctx, (name, description, shape, handler) => {
      const route: typeof handler = async args => {
        const runtime = resolveRuntimeMcpContext(ctx);
        if (ROOT_ONLY_WORKER_TOOLS.has(name)) {
          const authorization = authorizeSendToLeadCaller(runtime);
          if (!authorization.ok) { options.onReportRejected?.(); return text(authorization.error, true); }
        }
        const forwarded = await deps.forwardRemoteWorkerTool?.(runtime, name, args);
        if (forwarded) {
          const requestedReportId = typeof (args as Record<string, unknown>).report_id === 'string'
            ? ((args as Record<string, unknown>).report_id as string).trim()
            : '';
          if (
            name === 'read_lead_history'
            && requestedReportId.length > 0
            && !forwarded.isError
          ) {
            const payloadText = forwarded.content[0]?.text;
            let parsed: Record<string, unknown> | null = null;
            try {
              const value = typeof payloadText === 'string' ? JSON.parse(payloadText) : null;
              if (value && typeof value === 'object' && !Array.isArray(value)) {
                parsed = value as Record<string, unknown>;
              }
            } catch {
              parsed = null;
            }
            if (!parsed || typeof parsed.report_id !== 'string' || typeof parsed.text !== 'string') {
              return text({
                error: 'Lead does not support reading a report by report_id yet; call read_lead_history without report_id to page through Lead history instead.',
                code: 'REPORT_READ_UNSUPPORTED',
                report_id: requestedReportId,
              }, true);
            }
          }
          return forwarded;
        }
        return handler(args);
      };
      register(name, description, shape, args => deps.withInputAttempt ? deps.withInputAttempt(() => route(args)) : route(args));
    }, options);
  };
  const enabled = (ctx: McpProviderContext) =>
    ctx.vendorOptions?.orcaRole === 'worker'
    || ctx.vendorOptions?.orcaRemoteWorker === true
    || ctx.agentKind === 'codex'
    || (ctx.agentKind === 'pi' && typeof ctx.getSessionContext === 'function');

  return {
    name: 'orca_worker_bridge',
    prepareLeadReportAcceptance(sessionId: string) {
      const session = deps.getMaker().getSession(sessionId);
      if (!session || session.getStatus() === 'closed') return undefined;
      const accepted = prepareLeadAcceptance(captureLiveSession(leadCaptures, session));
      return { accepted, rollback: accepted.rollback };
    },
    isEnabled: enabled,
    toClaudeSdkConfig: (ctx: McpProviderContext) => {
      if (!enabled(ctx)) return null;
      const server = new McpServer({ name: 'orca_worker_bridge', version: '0.1.0' });
      registerRoutedTools(ctx, (name, description, shape, handler) => {
        server.tool<z.ZodRawShape>(name, description, shape, async args => handler(args as z.output<z.ZodObject<typeof shape>>));
      });
      return { type: 'sdk' as const, name: 'orca_worker_bridge', instance: server };
    },
    async invokeTool(
      ctx: McpProviderContext, tool: string, args: Record<string, unknown>,
      options: WorkerBridgeInvokeOptions = {},
    ): Promise<OrcaToolResult> {
      let invoke: (() => Promise<OrcaToolResult>) | undefined;
      registerRoutedTools(ctx, (name, _description, shape, handler) => {
        if (name === tool) invoke = () => handler(z.object(shape).parse(args));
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
