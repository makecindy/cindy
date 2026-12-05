/**
 * Lead 所在电脑侧：驱动在另一台电脑(运行设备)上运行的协同 Worker。
 *
 * 远端 Worker 在本机只有一条代理任务行(不跑 Agent)，真实任务在运行设备上。本模块负责：
 *  - 派活：经 `maker:input:enqueue` 投递到运行设备的任务，按 clientId 幂等；
 *  - 轮询：每台设备一次 `maker:list-active` 得到全部远端 Worker 的运行状态，派活后加快节奏；
 *  - 回报：派出的消息已进入对话(投递回执 accepted)且运行设备不在跑时，按该 user 的 clientId
 *    找对应的 assistant 回复交给 auto-bridge；按消息 id 去重，断线重连后自然补报；
 *  - 可达性：设备调用失败即标为不可达，恢复后自动回到在线，不判失败、不重派。
 *
 * 用户在运行设备上直接发的消息(插话)不会触发回报：只有本机派出、仍在等待回报的消息才会。
 */
import {
  type InputDeliveryProjection,
  type OrcaRemoteWorkerModelIdentity,
  readOrcaWorkerModelIdentity,
  DL_HISTORY_MESSAGES_CHANNEL,
  ORCA_REMOTE_WORKER_RELEASE_CHANNEL,
} from '@cindy/device-link';
import { formatAgentMessage, formatOrcaCommunicationMessage } from '@cindy/orca-workflow';
import type { OrcaRemotePendingReport } from '../../shared/orcaRemoteWorker.js';

import type {
  AgentInputCreateOpts,
  AgentInputProjection,
  AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import type { HistoryCursor, HistoryMessage, HistoryPage } from '../localDb/chatHistoryReader.js';
import { isVisibleSenderAnchorRow } from './senderMessageAnchor.js';

export interface RemoteWorkerRef {
  workerId: string;
  teamId: string;
  leadSessionId: string;
  /** 本机代理任务行 id；Orca 状态机、auto-bridge 都以它为键。 */
  proxySessionId: string;
  deviceId: string;
  /** 运行设备上的真实任务 id。 */
  remoteSessionId: string;
  lastBridgedMessageId: string | null;
  pendingReport?: OrcaRemotePendingReport | null;
}

export interface RemoteWorkerTurnEnd {
  status: 'done' | 'error';
  finalText: string;
  diagnostic?: string;
}

/** Local host context, not a Device Link payload. */
export interface RemoteWorkerReportContext {
  proxySessionId: string;
  inputClientIds: string[];
  messageId?: string;
  senderMessageClientId?: string;
}
type ReportDelivery = NonNullable<OrcaRemotePendingReport['delivery']>;
type SettleReport = (commit: (markWorkerDone: boolean) => Promise<boolean>) => Promise<void>;

export type RemoteWorkerDispatchResult =
  | {
      ok: true;
      mode: 'dispatched' | 'queued' | 'unknown';
      /** Accepted input's Agent; queued deliveries retain the pre-enqueue Agent. */
      agentKind: AgentInputCreateOpts['agentKind'];
    }
  | {
      ok: false;
      code: 'DEVICE_UNREACHABLE' | 'SESSION_NOT_FOUND' | 'SEND_FAILED';
      message: string;
    };

export interface OrcaRemoteWorkerRuntimeDeps {
  createReportId(): string;
  readLeadReportReceipt(leadSessionId: string, clientId: string): Promise<'pending' | 'accepted' | 'removed' | 'unknown'>;
  captureReportedTurn(proxySessionId: string): SettleReport;
  /** 调用运行设备的 channel；失败抛出 Error(message 形如 `[CODE] ...`)。 */
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
  deviceName(deviceId: string): string;
  saveReport(
    workerId: string,
    pending: OrcaRemotePendingReport | null,
    messageId?: string,
    markWorkerDone?: boolean,
  ): Promise<void>;
  isOwnerCurrent?(): boolean;
  notifyBlockedInput(ref: RemoteWorkerRef, noticeId: string, message: string, isCurrent: () => boolean): Promise<boolean>;
  onTurnStarted(proxySessionId: string): Promise<void>;
  /** 同步冻结已完成宿主 accepted 生命周期的回报身份，异步收尾不得重新读取新派活身份。 */
  captureTurnEnded(proxySessionId: string): (turn: RemoteWorkerTurnEnd, report: RemoteWorkerReportContext) => Promise<boolean>;
  /** 可达性或运行状态变化，供协同面板刷新。 */
  onWorkerStateChanged(leadSessionId: string): void;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

/** 派活后的轮询间隔；没有待回报时只做低频的可达性刷新。 */
export const REMOTE_WORKER_FAST_POLL_MS = 2_000;
export const REMOTE_WORKER_IDLE_POLL_MS = 15_000;
/** 消息已进入对话、设备不在跑，但还没有新回复时，最多再等这么多轮才按异常收尾。 */
const MISSING_REPLY_POLLS = 15;
/** `local-db:history:messages` 的 contentCharLimit 只接受 1–8000。 */
const MAX_REPORT_CHARS = 8_000;
/** 单轮只读最多 2000 行 user/assistant，预算用尽后下一轮从游标续读。 */
const REPORT_HISTORY_PAGE_SIZE = 100;
const REPORT_HISTORY_MAX_PAGES = 20;

/** 视为「设备当前不可达」的错误码：relay / 链路 / 本机开关 / 熔断。其余错误按普通失败处理。 */
const UNREACHABLE_CODES = new Set([
  'DEVICE_OFFLINE',
  'REMOTE_DISABLED',
  'ACCESS_REVOKED',
  'INVOKE_TIMEOUT',
  'LINK_NOT_OPEN',
  'NOT_CONNECTED',
  'DEVICE_LINK_NOT_CONNECTED',
  'DEVICE_LINK_CONTROL_DISABLED',
  'DEVICE_LINK_STANDBY',
  'DEVICE_UNRESPONSIVE',
]);

interface AwaitingReport {
  clientIds: string[];
  baselineMessageId: string | null;
  startedNotified: boolean;
  turnStartPromise?: Promise<void>;
  missingReplyPolls: number;
  terminalHandler: ReturnType<OrcaRemoteWorkerRuntimeDeps['captureTurnEnded']> | null;
  /** 宿主 accepted 回调失败时恢复上一代原对象；确认成功后释放。 */
  previous: AwaitingReport | null;
  historyScan: ReportHistoryScan | null;
}

interface ReportHistoryScan {
  cursor: HistoryCursor | null;
  reply: { id: string; text: string } | null;
  newerInput: boolean;
  terminalError: boolean;
}

interface WorkerState {
  blockedNotice?: { clientId: string; retryAt: number };
  ref: RemoteWorkerRef;
  inTurn: boolean;
  awaiting: AwaitingReport | null;
  /** 运行设备上的工作目录(只做展示)；重启后首次轮询时补读。 */
  workingDir: string | null;
  modelIdentity?: OrcaRemoteWorkerModelIdentity;
  persistence: Promise<void>;
  reporting: Promise<void> | null;
  delivery: ReportDelivery | undefined;
}

function errorCode(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err);
  const match = /^\[([A-Z_]+)\]/.exec(message);
  if (match) return match[1] ?? null;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === 'string'
          ? block
          : block &&
              typeof block === 'object' &&
              typeof (block as { text?: unknown }).text === 'string'
            ? (block as { text: string }).text
            : '',
      )
      .filter(Boolean)
      .join('\n');
  }
  if (
    content &&
    typeof content === 'object' &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    return (content as { text: string }).text;
  }
  return '';
}

function agentKindOf(value: unknown): AgentInputCreateOpts['agentKind'] {
  return value === 'codex' || value === 'pi' || value === 'acp' ? value : 'claude-code';
}

interface RemoteSessionRow {
  orcaRemoteLead?: { releasedAt?: number } | null;
  agentKind?: unknown;
  workingDir?: unknown;
  model?: unknown;
  providerId?: unknown;
  effort?: unknown;
  permissionMode?: unknown;
  fastMode?: unknown;
  planModeEnabled?: unknown;
  sdkSessionId?: unknown;
}

/** 远端任务的建会话参数取自运行设备的任务记录；本机不知道它的原生会话 id 等运行态。 */
function createOptsFromRow(row: RemoteSessionRow): AgentInputCreateOpts {
  const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  return {
    agentKind: agentKindOf(row.agentKind === 'cc' ? 'claude-code' : row.agentKind),
    workingDir: str(row.workingDir) ?? '',
    model: str(row.model) ?? '',
    ...(str(row.providerId) ? { providerId: str(row.providerId) } : {}),
    ...(str(row.effort) ? { effort: str(row.effort) } : {}),
    ...((typeof row.fastMode === 'boolean' || row.fastMode === 'ultrafast') ? { fastMode: row.fastMode } : {}),
    ...(str(row.permissionMode) ? { permissionMode: str(row.permissionMode) } : {}),
    ...(typeof row.planModeEnabled === 'boolean' ? { planMode: row.planModeEnabled } : {}),
    ...(str(row.sdkSessionId) ? { resumeSessionId: str(row.sdkSessionId) } : {}),
  };
}

/** Keep the real Lead-assigned identity in the model-facing message, as for local Workers. */
export function buildRemoteWorkerQueuedMessage(params: {
  workerId?: string;
  clientId: string;
  rawContent: string;
  senderMessageClientId?: string;
  createOpts: AgentInputCreateOpts;
  createdAt: string;
}): AgentInputQueuedMessage {
  const persistedContent = formatOrcaCommunicationMessage('lead', params.rawContent);
  return {
    clientId: params.clientId,
    durableDelivery: true,
    text: formatAgentMessage('lead', params.rawContent, params.workerId)
      + (params.workerId ? '\n(Cross-device Worker: bridge availability depends on both devices; final replies are automatically reported to the Lead.)' : ''),
    persistedContent,
    model: params.createOpts.model,
    effort: params.createOpts.effort ?? '',
    permissionMode: params.createOpts.permissionMode ?? 'auto',
    workingDir: params.createOpts.workingDir,
    chatMessage: {
      clientId: params.clientId,
      role: 'user',
      content: persistedContent,
      createdAt: params.createdAt,
    },
    createOpts: params.createOpts,
    origin: {
      kind: 'orca',
      senderLabel: 'Lead',
      displayText: params.rawContent,
      ...(params.senderMessageClientId ? { senderMessageClientId: params.senderMessageClientId } : {}),
    },
  };
}

export function createOrcaRemoteWorkerRuntime(deps: OrcaRemoteWorkerRuntimeDeps) {
  const workers = new Map<string, WorkerState>();
  const unreachableDevices = new Set<string>();
  let timer: unknown = null;
  let polling = false;
  let stopped = false;

  const current = (state: WorkerState) =>
    !stopped &&
    workers.get(state.ref.proxySessionId) === state &&
    deps.isOwnerCurrent?.() !== false;

  function persist(
    state: WorkerState,
    settled?: AwaitingReport,
    messageId?: string,
  ): Promise<void> {
    const write = state.persistence
      .catch(() => undefined)
      .then(async () => {
        if (!current(state)) throw new Error('remote worker owner changed');
        const pending = state.awaiting === settled ? null : state.awaiting;
        await deps.saveReport(
          state.ref.workerId,
          pending
            ? {
                clientIds: pending.clientIds,
                baselineMessageId: pending.baselineMessageId,
                ...(state.delivery ? { delivery: state.delivery } : {}),
              }
            : null,
          messageId,
        );
        if (!current(state)) return;
        if (messageId) state.ref = { ...state.ref, lastBridgedMessageId: messageId };
        if (settled && state.awaiting === settled) state.awaiting = null;
      });
    state.persistence = write;
    return write;
  }

  function deviceUnreachable(err: unknown): boolean {
    const code = errorCode(err);
    return code !== null && UNREACHABLE_CODES.has(code);
  }

  function leadsOnDevice(deviceId: string): string[] {
    return [
      ...new Set(
        [...workers.values()]
          .filter((state) => state.ref.deviceId === deviceId)
          .map((state) => state.ref.leadSessionId),
      ),
    ];
  }

  function setReachable(deviceId: string, reachable: boolean): void {
    const changed = reachable
      ? unreachableDevices.delete(deviceId)
      : !unreachableDevices.has(deviceId);
    if (!reachable) unreachableDevices.add(deviceId);
    if (changed) {
      deps.log.info('orca remote worker device reachability changed', { deviceId, reachable });
      for (const lead of leadsOnDevice(deviceId)) deps.onWorkerStateChanged(lead);
    }
  }

  function schedule(): void {
    if (stopped) return;
    if (timer !== null) deps.clearTimeout(timer);
    timer = null;
    if (workers.size === 0) return;
    const fast = [...workers.values()].some((state) => state.awaiting !== null);
    timer = deps.setTimeout(
      () => {
        timer = null;
        void pollOnce().finally(schedule);
      },
      fast ? REMOTE_WORKER_FAST_POLL_MS : REMOTE_WORKER_IDLE_POLL_MS,
    );
  }

  async function lastAssistantMessage(ref: RemoteWorkerRef): Promise<{
    id: string | null;
    text: string;
    terminalError: boolean;
  }> {
    const page = (await deps.invoke(ref.deviceId, DL_HISTORY_MESSAGES_CHANNEL, [
      {
        sessionId: ref.remoteSessionId,
        workdir: null,
        fromMs: null,
        toMs: null,
        agentKind: null,
        roles: ['assistant'],
        includeRewound: false,
        limit: 1,
        cursor: null,
        order: 'desc',
        contentCharLimit: MAX_REPORT_CHARS,
      },
    ])) as {
      items?: Array<{ id?: unknown; content?: unknown }>;
      terminal?: { status?: unknown } | null;
    };
    const item = Array.isArray(page?.items) ? page.items[0] : undefined;
    return {
      id: typeof item?.id === 'string' ? item.id : null,
      text: textOf(item?.content).slice(-MAX_REPORT_CHARS),
      terminalError: page?.terminal?.status === 'error',
    };
  }

  async function readDelivery(ref: RemoteWorkerRef, clientIds: string[]): Promise<{
    states: string[];
    dispatchedInput?: InputDeliveryProjection['dispatchedInput'];
    blockedHead?: string;
    waitingForTurn: boolean;
  }> {
    const projection = (await deps.invoke(ref.deviceId, 'maker:input:get-projection', [
      ref.remoteSessionId,
      { deliveryClientIds: clientIds },
    ])) as Partial<Pick<AgentInputProjection,
      'turnInProgress' | 'autoResumePending' | 'usageLimitWait' | 'pendingQueue' | 'recovery' | 'error'
    >> & InputDeliveryProjection;
    const receipts = Array.isArray(projection?.deliveryReceipts) ? projection.deliveryReceipts : [];
    const states = clientIds.map((id) => {
      const receipt = receipts.find((entry) => entry.clientId === id);
      return typeof receipt?.state === 'string' ? receipt.state : 'unknown';
    });
    const ownsInput = (item: AgentInputQueuedMessage): boolean => {
      const sourceId = item.retrySourceClientId ?? item.supersedesUserClientId ?? item.clientId;
      return typeof sourceId !== 'string' || clientIds.includes(sourceId);
    };
    const pendingQueue = Array.isArray(projection?.pendingQueue) ? projection.pendingQueue : [];
    // An unrelated phone input's recovery must not hold an older completed Lead reply.
    const recovery = projection?.recovery;
    let ownsRecovery = true;
    if (recovery?.kind === 'active-turn') {
      ownsRecovery = ownsInput(recovery.item);
    } else if (recovery?.kind === 'queue-head') {
      const queued = pendingQueue.find(item => item?.clientId === recovery.clientId);
      ownsRecovery = queued ? ownsInput(queued) : clientIds.includes(recovery.clientId);
    }
    const pendingResume = pendingQueue.some(item => item?.autoResume === true && ownsInput(item));
    return {
      states,
      blockedHead: recovery?.kind === 'queue-head' && pendingQueue[0]?.clientId === recovery.clientId
        && /^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED): \[SUBSCRIPTION_ACCOUNT_UNAVAILABLE\]/.test(projection?.error ?? '')
        && states[clientIds.indexOf(recovery.clientId)] === 'pending' ? recovery.clientId : undefined,
      dispatchedInput: projection?.dispatchedInput,
      // autoResumePending covers backoff and preparation; it is absent while the
      // hidden continuation is queued. turnInProgress also fences a stale idle
      // snapshot while the vendor/dispatch/terminal-persistence boundary is busy.
      waitingForTurn: projection?.turnInProgress === true || pendingResume || (ownsRecovery && (
        !!projection?.autoResumePending || !!projection?.usageLimitWait
      )),
    };
  }

  async function replyForInputs(
    ref: RemoteWorkerRef,
    clientIds: string[],
    scan: ReportHistoryScan,
  ): Promise<{
    id: string | null;
    text: string;
    terminalError: boolean;
    complete: boolean;
    senderMessageClientId?: string;
  }> {
    const inputs = new Set(clientIds);
    for (let pageIndex = 0; pageIndex < REPORT_HISTORY_MAX_PAGES; pageIndex += 1) {
      const page = (await deps.invoke(ref.deviceId, DL_HISTORY_MESSAGES_CHANNEL, [
        {
          sessionId: ref.remoteSessionId,
          workdir: null,
          fromMs: null,
          toMs: null,
          agentKind: null,
          roles: ['user', 'assistant'],
          includeRewound: false,
          limit: REPORT_HISTORY_PAGE_SIZE,
          cursor: scan.cursor,
          order: 'desc',
          contentCharLimit: MAX_REPORT_CHARS,
        },
      ])) as HistoryPage<
        Pick<HistoryMessage, 'id' | 'clientId' | 'role' | 'content' | 'agentMeta'>
      > & {
        terminal?: { status?: unknown } | null;
      };
      if (scan.cursor === null) scan.terminalError = page?.terminal?.status === 'error';
      for (const item of Array.isArray(page?.items) ? page.items : []) {
        // 子 Agent 的消息不构成顶层输入/回复边界。
        if ((item.agentMeta as { parentUuid?: unknown } | null)?.parentUuid) continue;
        if (item.role === 'assistant' && typeof item.id === 'string' && !scan.reply) {
          scan.reply = { id: item.id, text: textOf(item.content).slice(-MAX_REPORT_CHARS) };
        } else if (item.role === 'user') {
          // 自动续跑(额度恢复后、供应商组换电脑后)的隐藏消息接着同一次派活，不是插话：它之后的回复照常收尾。
          if ((item.agentMeta as { autoResume?: unknown } | null)?.autoResume === true) continue;
          if (typeof item.clientId === 'string' && inputs.has(item.clientId)) {
            return {
              id: scan.reply?.id ?? null,
              text: scan.reply?.text ?? '',
              terminalError: !scan.newerInput && scan.terminalError,
              complete: true,
              ...(isVisibleSenderAnchorRow({ ...item, clientId: item.clientId, content: textOf(item.content) })
                ? { senderMessageClientId: item.clientId }
                : {}),
            };
          }
          // 倒序先遇到的非 Lead 输入及其回复属于插话，不能用来收尾派活。
          scan.newerInput = true;
          scan.reply = null;
        }
      }
      if (!page?.hasMore) return { id: null, text: '', terminalError: false, complete: true };
      if (!page.nextCursor || page.nextCursor.id === scan.cursor?.id) {
        throw new Error('remote worker history pagination cursor did not advance');
      }
      scan.cursor = page.nextCursor;
    }
    return { id: null, text: '', terminalError: false, complete: false };
  }

  async function finishTurn(
    state: WorkerState,
    turn: RemoteWorkerTurnEnd,
    messageId: string | null,
    awaiting: AwaitingReport,
    inputClientIds: string[],
    senderMessageClientId?: string,
  ) {
    if (!current(state) || state.awaiting !== awaiting) return;
    state.inTurn = false;
    // TeamService 拒收回报时正常返回；必须取得结清确认后才推进去重游标。
    if (!(await awaiting.terminalHandler!(turn, {
      proxySessionId: state.ref.proxySessionId, inputClientIds: [...inputClientIds],
      ...(messageId ? { messageId } : {}),
      ...(senderMessageClientId ? { senderMessageClientId } : {}),
    })) || !current(state) || state.awaiting !== awaiting) return;
    await persist(state, awaiting, messageId ?? undefined);
    deps.onWorkerStateChanged(state.ref.leadSessionId);
  }

  async function checkAwaiting(state: WorkerState, running: boolean): Promise<void> {
    const awaiting = state.awaiting;
    if (!awaiting?.terminalHandler) return;
    const pendingIds = awaiting.clientIds;
    // Unknown old reports stay fenced. New assignments still have their own
    // acceptance/history checks; merely enqueueing B cannot re-report A.
    const clientIds = pendingIds.filter(id => !state.delivery?.inputClientIds.includes(id));
    if (!clientIds.length) return;
    if (running) {
      awaiting.historyScan = null;
      awaiting.missingReplyPolls = 0;
      if (!awaiting.startedNotified) {
        awaiting.startedNotified = true;
        awaiting.turnStartPromise = deps.onTurnStarted(state.ref.proxySessionId);
        await awaiting.turnStartPromise;
      }
      return;
    }
    const delivery = await readDelivery(state.ref, clientIds);
    if (!current(state) || state.awaiting !== awaiting || awaiting.clientIds !== pendingIds) return;
    if (delivery.waitingForTurn) {
      awaiting.historyScan = null;
      awaiting.missingReplyPolls = 0;
      return;
    }
    const blocked = delivery.blockedHead;
    if (blocked && (state.blockedNotice?.clientId !== blocked || state.blockedNotice.retryAt <= deps.now())) {
      const notice = { clientId: blocked, retryAt: deps.now() + 60_000 };
      state.blockedNotice = notice;
      const noticeId = `orca-blocked:${blocked}`;
      const receipt = await deps.readLeadReportReceipt(state.ref.leadSessionId, noticeId);
      const isCurrent = () => current(state) && state.awaiting === awaiting && awaiting.clientIds === pendingIds;
      if (!isCurrent()) return;
      const message = `运行设备上的订阅账号不可用，派活消息 ${blocked} 仍在 Worker 队首。可在本机打开该 Worker 的任务，重试原消息或撤回它，让后续消息继续。`;
      if (receipt !== 'unknown' || await deps.notifyBlockedInput(state.ref, noticeId, message, isCurrent)) {
        notice.retryAt = Infinity;
      }
    }
    const { states } = delivery;
    // 仍在运行设备的队列里(排在用户插话之后等)，继续等。
    if (states.some((value) => value === 'pending')) return;
    if (states.every((value) => value === 'removed')) {
      await finishTurn(
        state,
        {
          status: 'error',
          finalText: '',
          diagnostic: `派给 ${deps.deviceName(state.ref.deviceId)} 的消息在那台电脑上被撤回，Worker 没有执行。`,
        },
        null,
        awaiting,
        clientIds,
      );
      return;
    }
    const scan = (awaiting.historyScan ??= {
      cursor: null,
      reply: null,
      newerInput: false,
      terminalError: false,
    });
    const last = await replyForInputs(
      state.ref,
      // 崩溃可能发生在预写身份之后、enqueue 之前，也可能只是投递回执过期。
      // unknown 同样查历史，查不到时按有限轮数报告未确认执行，绝不盲目重发。
      clientIds.filter((_, index) => states[index] !== 'removed'),
      scan,
    );
    // 历史读取期间又派入新任务时保留新的 awaiting，下一轮按完整输入集合复核。
    if (!current(state) || state.awaiting !== awaiting || awaiting.clientIds !== pendingIds) return;
    // A retry can start while a history page is in flight. Recheck before using
    // its candidate, even for a partial scan, so a pre-recovery cursor/text
    // cannot survive into the completed continuation and hide its final reply.
    const latest = await readDelivery(state.ref, clientIds);
    if (!current(state) || state.awaiting !== awaiting || awaiting.clientIds !== pendingIds) return;
    if (latest.waitingForTurn || latest.states.some((value, index) => value !== states[index])) {
      awaiting.historyScan = null;
      awaiting.missingReplyPolls = 0;
      return;
    }
    // 扫描预算不足不代表没有回复，保留当前游标与候选，下一轮继续。
    if (!last.complete) return;
    awaiting.historyScan = null;
    if (
      last.id &&
      last.id !== awaiting.baselineMessageId &&
      last.id !== state.ref.lastBridgedMessageId
    ) {
      await finishTurn(
        state,
        { status: last.terminalError ? 'error' : 'done', finalText: last.text },
        last.id,
        awaiting,
        clientIds,
        last.senderMessageClientId,
      );
      return;
    }
    awaiting.missingReplyPolls += 1;
    if (last.terminalError || awaiting.missingReplyPolls >= MISSING_REPLY_POLLS) {
      await finishTurn(
        state,
        {
          status: 'error',
          finalText: '',
          diagnostic: states.some((value) => value === 'unknown')
            ? `无法确认派给 ${deps.deviceName(state.ref.deviceId)} 的消息是否执行，请检查运行设备上的任务。消息没有重新发送。`
            : last.terminalError
              ? `Worker 在 ${deps.deviceName(state.ref.deviceId)} 上异常结束，没有产生回复。`
              : `Worker 在 ${deps.deviceName(state.ref.deviceId)} 上本轮结束，但没有产生回复。`,
        },
        null,
        awaiting,
        clientIds,
      );
    }
  }

  async function pollDevice(deviceId: string, states: WorkerState[]): Promise<void> {
    // Lead already owns these reports even when the execution device is offline.
    for (const state of states) {
      if (!current(state) || !state.delivery || state.reporting) continue;
      try { await withReportLock(state, () => reconcileReportDelivery(state)); }
      catch (error) {
        if (current(state)) deps.log.warn('orca remote worker: report reconciliation failed', {
          workerId: state.ref.workerId, err: errorMessage(error),
        });
      }
    }
    let active: Map<string, boolean>;
    let identities: Map<string, OrcaRemoteWorkerModelIdentity | undefined>;
    try {
      const result = (await deps.invoke(deviceId, 'maker:list-active', [
        { summary: true, snapshotVersion: 2, orcaWorkerModelSessionIds: states.map(state => state.ref.remoteSessionId) },
      ])) as { sessions?: Array<{ sessionId?: unknown; isTurnRunning?: unknown; workerModelIdentity?: unknown }> };
      active = new Map(
        (Array.isArray(result?.sessions) ? result.sessions : [])
          .filter((entry) => typeof entry.sessionId === 'string')
          .map((entry) => [entry.sessionId as string, entry.isTurnRunning === true]),
      );
      identities = new Map(
        (Array.isArray(result?.sessions) ? result.sessions : [])
          .filter(entry => typeof entry.sessionId === 'string')
          .map(entry => [entry.sessionId as string, readOrcaWorkerModelIdentity(entry.workerModelIdentity)]),
      );
      if (!states.some(current)) return;
      setReachable(deviceId, true);
    } catch (err) {
      if (!states.some(current)) return;
      if (deviceUnreachable(err)) setReachable(deviceId, false);
      deps.log.warn('orca remote worker: poll failed', { deviceId, err: errorMessage(err) });
      return;
    }
    for (const state of states) {
      if (!current(state)) continue;
      if (state.workingDir === null) await readWorkingDir(state);
      if (!current(state)) continue;
      const running = active.get(state.ref.remoteSessionId) === true;
      const identity = identities.get(state.ref.remoteSessionId);
      const changed = running !== state.inTurn || JSON.stringify(identity) !== JSON.stringify(state.modelIdentity);
      state.modelIdentity = identity;
      state.inTurn = running;
      try {
        await checkAwaiting(state, running);
      } catch (err) {
        if (!current(state)) continue;
        if (deviceUnreachable(err)) setReachable(deviceId, false);
        deps.log.warn('orca remote worker: report check failed', {
          workerId: state.ref.workerId,
          err: errorMessage(err),
        });
      }
      if (changed && current(state)) deps.onWorkerStateChanged(state.ref.leadSessionId);
    }
  }

  async function readWorkingDir(state: WorkerState): Promise<void> {
    try {
      const row = (await deps.invoke(state.ref.deviceId, 'local-db:sessions:get', [
        state.ref.remoteSessionId,
      ])) as RemoteSessionRow | null;
      if (current(state) && typeof row?.workingDir === 'string' && row.workingDir) {
        state.workingDir = row.workingDir;
        deps.onWorkerStateChanged(state.ref.leadSessionId);
      }
    } catch {
      // 只影响展示，下一轮再试。
    }
  }

  async function pollOnce(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      const byDevice = new Map<string, WorkerState[]>();
      for (const state of workers.values()) {
        byDevice.set(state.ref.deviceId, [...(byDevice.get(state.ref.deviceId) ?? []), state]);
      }
      await Promise.all([...byDevice].map(([deviceId, states]) => pollDevice(deviceId, states)));
    } finally {
      polling = false;
    }
  }

  function withReportLock<T>(state: WorkerState, task: () => Promise<T>): Promise<T> {
    const operation = (state.reporting ?? Promise.resolve()).then(task);
    const tail = operation.then(() => undefined, () => undefined);
    state.reporting = tail;
    void tail.then(() => { if (state.reporting === tail) state.reporting = null; });
    return operation;
  }

  function captureReportSettlement(
    proxySessionId: string, reportedInputClientIds: readonly string[] = [],
    settleTeam?: SettleReport, delivery?: ReportDelivery,
  ): () => Promise<boolean> {
    const state = workers.get(proxySessionId);
    const awaiting = state?.awaiting;
    const reported = new Set(reportedInputClientIds.filter(id => awaiting?.clientIds.includes(id)));
    return async () => {
      if (!state || !current(state) || (!reported.size && (!delivery || state.delivery !== delivery))) return false;
      if (awaiting) awaiting.startedNotified = true;
      await awaiting?.turnStartPromise;
      const write = state.persistence.catch(() => undefined).then(async () => {
        const pending = state.awaiting;
        const ownsDelivery = () => !!delivery && state.delivery === delivery;
        if (!current(state) || (!pending?.clientIds.some(id => reported.has(id)) && !ownsDelivery())) return false;
        const retire = async (markWorkerDone: boolean): Promise<boolean> => {
          const latest = state.awaiting;
          if (!current(state) || (!latest?.clientIds.some(id => reported.has(id)) && !ownsDelivery())) return false;
          const remaining = latest?.clientIds.filter(id => !reported.has(id)) ?? [];
          const retainedDelivery = state.delivery === delivery ? undefined : state.delivery;
          const next = remaining.length ? {
            clientIds: remaining, baselineMessageId: latest!.baselineMessageId,
            ...(retainedDelivery ? { delivery: retainedDelivery } : {}),
          } : null;
          // Automatic completion has already persisted done/error. Recovery must preserve it.
          if (markWorkerDone && delivery?.kind !== 'automatic') {
            await deps.saveReport(state.ref.workerId, next, delivery?.messageId, true);
          } else if (delivery?.messageId) {
            await deps.saveReport(state.ref.workerId, next, delivery.messageId);
          } else await deps.saveReport(state.ref.workerId, next);
          if (!current(state)) return false;
          if (state.delivery === delivery) state.delivery = undefined;
          if (delivery?.messageId) state.ref = { ...state.ref, lastBridgedMessageId: delivery.messageId };
          // Prune rollback chains too, so a failed B cannot resurrect reported A.
          state.awaiting = pruneReportedInputs(state.awaiting, reported);
          return true;
        };
        if (pending?.clientIds.length && pending.clientIds.every(id => reported.has(id)) && settleTeam) await settleTeam(retire);
        else await retire(false);
        return current(state) && state.awaiting === null;
      });
      state.persistence = write.then(() => undefined, () => undefined);
      return write;
    };
  }

  async function reconcileReportDelivery(state: WorkerState): Promise<void> {
    const delivery = state.delivery;
    if (!delivery || !current(state)) return;
    const settle = captureReportSettlement(state.ref.proxySessionId, delivery.inputClientIds,
      deps.captureReportedTurn(state.ref.proxySessionId), delivery);
    const receipt = await deps.readLeadReportReceipt(state.ref.leadSessionId, delivery.clientId);
    if (!current(state) || state.delivery !== delivery || receipt === 'unknown') return;
    // pending/accepted transfer ownership to Lead; removed is an explicit cancellation.
    await settle();
  }

  function pruneReportedInputs(node: AwaitingReport | null, retired: ReadonlySet<string>): AwaitingReport | null {
    if (!node) return null;
    node.previous = pruneReportedInputs(node.previous, retired);
    const ids = node.clientIds.filter(id => !retired.has(id));
    if (!ids.length) return null;
    if (ids.length !== node.clientIds.length) {
      node.clientIds = ids;
      node.historyScan = null;
      node.missingReplyPolls = 0;
    }
    return node;
  }

  async function prepareReportDelivery(state: WorkerState, delivery: ReportDelivery): Promise<void> {
    const previous = state.delivery;
    const superseded = new Set(previous?.inputClientIds.filter(id => !delivery.inputClientIds.includes(id)));
    // A new explicit message may replace an unknown send, but its own rejection
    // cannot prove that older send was rejected. Retain only overlapping debt;
    // exclusive old inputs are intentionally retired by the new assignment.
    const retained: ReportDelivery[] = [];
    for (let cursor = previous; cursor; cursor = cursor.previous) {
      const inputClientIds = cursor.inputClientIds.filter(id => delivery.inputClientIds.includes(id));
      if (inputClientIds.length) {
        const { previous: _previous, ...receipt } = cursor;
        retained.push({ ...receipt, inputClientIds });
      }
    }
    for (let i = retained.length - 2; i >= 0; i--) retained[i].previous = retained[i + 1];
    if (retained.length) delivery.previous = retained[0];
    const write = state.persistence.catch(() => undefined).then(async () => {
      if (!current(state)) throw new Error('remote worker owner changed');
      const pending = state.awaiting;
      if (!pending) throw new Error('remote worker report inputs retired');
      // Replacing an unknown intent and retiring its exclusive inputs is one
      // durable write. A crash/failure cannot leave a gap with neither intent.
      await deps.saveReport(state.ref.workerId, {
        clientIds: pending.clientIds.filter(id => !superseded.has(id)),
        baselineMessageId: pending.baselineMessageId, delivery,
      });
      if (!current(state)) return;
      state.delivery = delivery;
      // Dispatch may have added another input during the write. Preserve it and
      // prune rollback chains without marking the unknown old turn successful.
      state.awaiting = pruneReportedInputs(state.awaiting, superseded);
    });
    state.persistence = write;
    await write;
  }

  async function runReportDelivery<T>(
    proxySessionId: string, inputClientIds: readonly string[],
    deliver: (clientId: string, onRejected: () => void) => Promise<T>, isAccepted: (result: T) => boolean,
    automatic?: { messageId?: string; alreadyReported: T },
  ): Promise<T> {
    const state = workers.get(proxySessionId);
    if (!state || !current(state)) throw new Error('remote worker owner changed');
    const ids = [...inputClientIds].filter(id => state.awaiting?.clientIds.includes(id));
    const settleTeam = deps.captureReportedTurn(proxySessionId);
    return withReportLock(state, async () => {
      await reconcileReportDelivery(state);
      if (!current(state)) throw new Error('remote worker owner changed');
      const delivery: ReportDelivery = {
        clientId: deps.createReportId(), inputClientIds: ids.filter(id => state.awaiting?.clientIds.includes(id)),
        kind: automatic ? 'automatic' : 'manual', ...(automatic?.messageId ? { messageId: automatic.messageId } : {}),
      };
      // Repeated explicit reports are distinct, including after their inputs were retired.
      if (!delivery.inputClientIds.length) return automatic
        ? automatic.alreadyReported : deliver(delivery.clientId, () => {});
      if (automatic && state.delivery && delivery.inputClientIds.some(id => state.delivery!.inputClientIds.includes(id))) {
        throw new Error('[REPORT_DELIVERY_UNCONFIRMED] Previous report delivery is unknown; check the Lead task before explicitly sending a new report.');
      }
      const settle = captureReportSettlement(proxySessionId, delivery.inputClientIds, settleTeam, delivery);
      await prepareReportDelivery(state, delivery);
      if (!current(state)) throw new Error('remote worker owner changed');
      let rejected = false;
      const result = await deliver(delivery.clientId, () => { rejected = true; });
      if (isAccepted(result)) await settle();
      else if (rejected && current(state) && state.delivery === delivery) {
        await reconcileReportDelivery(state);
        if (!current(state) || state.delivery !== delivery) return result;
        // Only a definite no-acceptance result permits the existing automatic retry.
        state.delivery = delivery.previous;
        try { await persist(state); }
        catch (error) { if (state.delivery === delivery.previous) state.delivery = delivery; throw error; }
      }
      else await reconcileReportDelivery(state);
      return result;
    });
  }

  return {
    track(ref: RemoteWorkerRef, opts: { workingDir?: string } = {}): void {
      const existing = workers.get(ref.proxySessionId);
      const workingDir = opts.workingDir || existing?.workingDir || null;
      if (existing) {
        existing.ref = ref;
        existing.workingDir = workingDir;
      } else {
        workers.set(ref.proxySessionId, {
          ref,
          inTurn: false,
          workingDir,
          persistence: Promise.resolve(),
          reporting: null,
          delivery: ref.pendingReport?.delivery,
          awaiting: ref.pendingReport
            ? {
                ...ref.pendingReport,
                startedNotified: false,
                missingReplyPolls: 0,
                terminalHandler: deps.captureTurnEnded(ref.proxySessionId),
                previous: null,
                historyScan: null,
              }
            : null,
        });
      }
      if (timer === null) schedule();
    },

    untrack(proxySessionId: string): void {
      workers.delete(proxySessionId);
      if (workers.size === 0) schedule();
    },

    isRemote(proxySessionId: string): boolean {
      return workers.has(proxySessionId);
    },

    get(proxySessionId: string): RemoteWorkerRef | null {
      return workers.get(proxySessionId)?.ref ?? null;
    },

    isTurnRunning(proxySessionId: string): boolean {
      return workers.get(proxySessionId)?.inTurn ?? false;
    },

    hasPendingReport(proxySessionId: string): boolean {
      return workers.get(proxySessionId)?.awaiting != null;
    },

    modelIdentity(proxySessionId: string): OrcaRemoteWorkerModelIdentity | undefined {
      return workers.get(proxySessionId)?.modelIdentity;
    },

    workingDir(proxySessionId: string): string | null {
      return workers.get(proxySessionId)?.workingDir ?? null;
    },

    isReachable(proxySessionId: string): boolean {
      const state = workers.get(proxySessionId);
      return state ? !unreachableDevices.has(state.ref.deviceId) : true;
    },

    async dispatch(params: {
      proxySessionId: string;
      rawContent: string;
      clientId: string;
      initialTask?: boolean;
      senderMessageClientId?: string;
      /** Lead 的 accepted 权限／状态复核必须先于运行设备持久入队。 */
      beforeEnqueue?: () => void | Promise<void>;
    }): Promise<RemoteWorkerDispatchResult> {
      const state = workers.get(params.proxySessionId);
      if (!state)
        return { ok: false, code: 'SESSION_NOT_FOUND', message: 'remote worker is not tracked' };
      const { ref } = state;
      const deviceName = deps.deviceName(ref.deviceId);
      let prepared: AwaitingReport | null = null;
      let acceptedCheckFailed = false;
      try {
        const row = (await deps.invoke(ref.deviceId, 'local-db:sessions:get', [
          ref.remoteSessionId,
        ])) as (RemoteSessionRow & { status?: unknown }) | null;
        if (typeof row?.workingDir === 'string' && row.workingDir)
          state.workingDir = row.workingDir;
        if (!row || row.orcaRemoteLead?.releasedAt !== undefined || (row.status !== undefined && row.status !== 'active')) {
          return {
            ok: false,
            code: 'SESSION_NOT_FOUND',
            message: `Worker 在 ${deviceName} 上的任务已不存在或已归档，消息没有发出。`,
          };
        }
        const baseline = state.awaiting?.baselineMessageId ?? (await lastAssistantMessage(ref)).id;
        if (!current(state)) throw new Error('remote worker owner changed');
        const createOpts = createOptsFromRow(row);
        const item = buildRemoteWorkerQueuedMessage({
          workerId: ref.workerId,
          clientId: params.clientId,
          rawContent: params.rawContent,
          ...(params.senderMessageClientId ? { senderMessageClientId: params.senderMessageClientId } : {}),
          createOpts,
          createdAt: new Date(deps.now()).toISOString(),
        });
        prepared = {
          clientIds: [...(state.awaiting?.clientIds ?? []), params.clientId].slice(-64),
          baselineMessageId: baseline,
          startedNotified: state.awaiting?.startedNotified ?? false,
          missingReplyPolls: 0,
          terminalHandler: null,
          previous: state.awaiting,
          historyScan: null,
        };
        state.awaiting = prepared;
        // 先落盘再发送；重启后用同一 clientId 核对回执和历史。
        await persist(state);
        if (!current(state)) throw new Error('remote worker owner changed');
        try {
          await params.beforeEnqueue?.();
        } catch (err) {
          acceptedCheckFailed = true;
          throw err;
        }
        if (!current(state) || state.awaiting !== prepared)
          throw new Error('remote worker owner or dispatch changed');
        const resolveReceipt = async (fallback: 'queued' | 'unknown', delivery?: Awaited<ReturnType<typeof readDelivery>> | null): Promise<RemoteWorkerDispatchResult> => {
          setReachable(ref.deviceId, true);
          schedule();
          if (params.initialTask) {
            // User history is durable before the execution host calls the engine.
            // An older host or a different active input cannot confirm this task.
            const snapshot = delivery === undefined
              ? await readDelivery(ref, [params.clientId]).catch(() => null)
              : delivery;
            const started = snapshot?.dispatchedInput;
            const kind = started?.agentKind;
            if (started?.clientId === params.clientId && (kind === 'claude-code' || kind === 'codex' || kind === 'pi')) {
              return { ok: true, mode: 'dispatched', agentKind: kind };
            }
            if (fallback === 'queued') return { ok: true, mode: 'queued', agentKind: createOpts.agentKind };
            // An old peer can corroborate receipt through history; only dispatchedInput proves engine handoff.
          }
          // Enqueue only acknowledges durable delivery. The send boundary can
          // still be applying a harness switch; neither the earlier session row
          // nor the last running-state poll identifies the accepting runtime.
          // Read the engine stamped on this exact accepted input, even if the
          // session has since switched again. Missing/old-peer evidence stays
          // queued and must never turn an already delivered input into a retry.
          try {
            const rows = await deps.invoke(ref.deviceId, 'local-db:messages:around-client-id', [
              ref.remoteSessionId, params.clientId, { radius: 0, contentCharLimit: 1 },
            ]) as Array<{ clientId?: unknown; role?: unknown; agentKind?: unknown }>;
            const accepted = Array.isArray(rows)
              ? rows.find((entry) => entry.clientId === params.clientId && entry.role === 'user')
              : undefined;
            const kind = accepted?.agentKind;
            if (params.initialTask && accepted) return { ok: true, mode: 'queued', agentKind: createOpts.agentKind };
            if (kind === 'cc' || kind === 'claude-code' || kind === 'codex' || kind === 'pi') {
              return { ok: true, mode: 'dispatched', agentKind: agentKindOf(kind === 'cc' ? 'claude-code' : kind) };
            }
          } catch {
            // The input may still be queued, or this read may be unavailable.
            // Existing polling owns recovery; do not re-enqueue or tear down the link.
          }
          return { ok: true, mode: fallback, agentKind: createOpts.agentKind };
        };
        try {
          await deps.invoke(ref.deviceId, 'maker:input:enqueue', [ref.remoteSessionId, item]);
        } catch (err) {
          // 请求可能已送达、只是回执丢了：按 clientId 查一次投递回执，已在队列或对话里就算送达，
          // 不重发(enqueue 按 clientId 幂等，但这里不做盲重试)。查不到再按失败处理。
          if (
            errorCode(err) === 'INVOKE_TIMEOUT' || errorCode(err) === 'DELIVERY_UNKNOWN' ||
            (err as { inFlight?: unknown })?.inFlight === true
          ) {
            const delivery = await readDelivery(ref, [params.clientId]).catch(() => null);
            const delivered = delivery?.states[0] ?? 'unknown';
            if (delivered === 'pending' || delivered === 'accepted') return resolveReceipt('queued', delivery);
            // 已发出但无法确认的请求保留身份，后续轮询核对，不让调用方重派同一工作。
            if (delivered !== 'removed') return resolveReceipt('unknown', delivery);
          }
          throw err;
        }
        return resolveReceipt('queued');
      } catch (err) {
        if (prepared && current(state) && state.awaiting === prepared) {
          state.awaiting = prepared.previous;
          await persist(state).catch((persistError) =>
            deps.log.warn('orca remote worker: rollback persistence failed', {
              workerId: ref.workerId,
              err: errorMessage(persistError),
            }),
          );
        }
        // 权限／状态拒绝沿用 TeamService 的取消异常，不能转换为已送达或吞掉原始原因。
        if (acceptedCheckFailed) throw err;
        if (!current(state))
          return { ok: false, code: 'SEND_FAILED', message: 'remote worker owner changed' };
        if (deviceUnreachable(err)) {
          setReachable(ref.deviceId, false);
          return {
            ok: false,
            code: 'DEVICE_UNREACHABLE',
            message: `${deviceName} 当前不可达（离线或已关闭远程控制），消息没有发出。`,
          };
        }
        if (errorCode(err) === 'NOT_FOUND') {
          return {
            ok: false,
            code: 'SESSION_NOT_FOUND',
            message: `Worker 在 ${deviceName} 上的任务已不存在，消息没有发出。`,
          };
        }
        return { ok: false, code: 'SEND_FAILED', message: errorMessage(err) };
      }
    },

    /** Host onAccepted/onAcceptedCommit 完成后才能冻结身份并允许回报。 */
    confirmDispatchAccepted(proxySessionId: string, clientId: string): void {
      const awaiting = workers.get(proxySessionId)?.awaiting;
      if (!awaiting || awaiting.clientIds.at(-1) !== clientId) return;
      awaiting.terminalHandler = deps.captureTurnEnded(proxySessionId);
      awaiting.previous = null;
    },

    /** Retire only inputs attested by the execution host, never the whole queued group. */
    captureReportSettlement,
    runReportDelivery,

    /** accepted 回调的原有异常继续上抛；这里只恢复 runtime 对应的旧回报代次。 */
    async rejectDispatchAcceptance(proxySessionId: string, clientId: string): Promise<void> {
      const state = workers.get(proxySessionId);
      if (!state?.awaiting || state.awaiting.clientIds.at(-1) !== clientId) return;
      state.awaiting = state.awaiting.previous;
      await persist(state);
      schedule();
    },

    /** 诊断用：运行设备上这条任务的最后一条回复(读不到返回空串)。 */
    async latestReply(proxySessionId: string): Promise<string> {
      const state = workers.get(proxySessionId);
      if (!state) return '';
      try {
        return (await lastAssistantMessage(state.ref)).text;
      } catch (err) {
        if (current(state) && deviceUnreachable(err)) setReachable(state.ref.deviceId, false);
        return '';
      }
    },

    /** 停止运行设备上的当前一轮；任务与记录保留。 */
    async abort(proxySessionId: string): Promise<boolean> {
      const state = workers.get(proxySessionId);
      if (!state) return false;
      try {
        await deps.invoke(state.ref.deviceId, 'maker:abort-session', [state.ref.remoteSessionId]);
        return true;
      } catch (err) {
        if (current(state) && deviceUnreachable(err)) setReachable(state.ref.deviceId, false);
        deps.log.warn('orca remote worker: abort failed', {
          proxySessionId,
          err: errorMessage(err),
        });
        return false;
      }
    },

    async abortRemote(
      ref: Pick<RemoteWorkerRef, 'deviceId' | 'remoteSessionId'>,
    ): Promise<boolean> {
      try {
        await deps.invoke(ref.deviceId, 'maker:abort-session', [ref.remoteSessionId]);
        return true;
      } catch (err) {
        if (errorCode(err) === 'NOT_FOUND') return true;
        deps.log.warn('orca remote worker: abort failed', {
          deviceId: ref.deviceId,
          err: errorMessage(err),
        });
        return false;
      }
    },

    /** 通知运行设备结束协同(任务与文件保留)。设备不可达时返回 false，由调用方留待重试。 */
    async release(ref: Pick<RemoteWorkerRef, 'deviceId' | 'remoteSessionId'>): Promise<boolean> {
      try {
        await deps.invoke(ref.deviceId, ORCA_REMOTE_WORKER_RELEASE_CHANNEL, [
          { sessionId: ref.remoteSessionId },
        ]);
        return true;
      } catch (err) {
        if (errorCode(err) === 'NOT_FOUND') return true;
        deps.log.warn('orca remote worker: release failed', {
          deviceId: ref.deviceId,
          err: errorMessage(err),
        });
        return false;
      }
    },

    /** 测试与关闭时用：立即跑一轮。 */
    pollNow: pollOnce,

    /** 账号切换后重建：清空登记与可达性，恢复调度(随后由调用方重新 track)。 */
    reset(): void {
      if (timer !== null) deps.clearTimeout(timer);
      timer = null;
      workers.clear();
      unreachableDevices.clear();
      stopped = false;
    },

    stop(): void {
      stopped = true;
      if (timer !== null) deps.clearTimeout(timer);
      timer = null;
    },
  };
}

export type OrcaRemoteWorkerRuntime = ReturnType<typeof createOrcaRemoteWorkerRuntime>;
