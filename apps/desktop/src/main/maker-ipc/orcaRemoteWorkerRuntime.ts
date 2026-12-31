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
import { queueRowAtFront } from '../../shared/agentInputQueue.js';
import type { HistoryCursor, HistoryMessage, HistoryPage } from '../localDb/chatHistoryReader.js';
import { isVisibleSenderAnchorRow } from './senderMessageAnchor.js';

export interface RemoteWorkerRef {
  workerId: string;
  teamId: string;
  leadSessionId: string;
  proxySessionId: string;
  deviceId: string;
  remoteSessionId: string;
  lastBridgedMessageId: string | null;
  pendingReport?: OrcaRemotePendingReport | null;
}

export interface RemoteWorkerTurnEnd {
  status: 'done' | 'error';
  finalText: string;
  diagnostic?: string;
}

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
  captureTurnEnded(proxySessionId: string): (turn: RemoteWorkerTurnEnd, report: RemoteWorkerReportContext) => Promise<boolean>;
  onWorkerStateChanged(leadSessionId: string): void;
  now(): number;
  monotonicNow?(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

export const REMOTE_WORKER_FAST_POLL_MS = 2_000;
export const REMOTE_WORKER_IDLE_POLL_MS = 15_000;
export const REMOTE_WORKER_OFFLINE_IDLE_POLL_MS = 60_000;
export const REMOTE_WORKER_POLL_FAIL_LOG_COOLDOWN_MS = 5 * 60_000;
const MISSING_REPLY_POLLS = 15;
const MAX_REPORT_CHARS = 8_000;
const REPORT_HISTORY_PAGE_SIZE = 100;
const REPORT_HISTORY_MAX_PAGES = 20;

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

const KNOWN_POLL_ERROR_CODES = new Set([
  ...UNREACHABLE_CODES,
  'BACKPRESSURE',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'CHANNEL_NOT_ALLOWED',
  'INVALID_PARAMS',
  'INTERNAL',
  'DELIVERY_UNKNOWN',
]);

function controlledPollErrorCode(err: unknown): string {
  const code = errorCode(err);
  return code && KNOWN_POLL_ERROR_CODES.has(code) ? code : 'UNKNOWN';
}

interface AwaitingReport {
  clientIds: string[];
  baselineMessageId: string | null;
  startedNotified: boolean;
  turnStartPromise?: Promise<void>;
  missingReplyPolls: number;
  terminalHandler: ReturnType<OrcaRemoteWorkerRuntimeDeps['captureTurnEnded']> | null;
  previous: AwaitingReport | null;
  historyScan: ReportHistoryScan | null;
}

interface ReportHistoryScan {
  cursor: HistoryCursor | null;
  reply: { id: string; text: string } | null;
  newerInput: boolean;
  terminalError: boolean;
}

interface WorkerBinding {
  worker: WorkerState;
  blockedNotice?: { clientId: string; retryAt: number };
  inTurn: boolean;
  workingDir: string | null;
  modelIdentity?: OrcaRemoteWorkerModelIdentity;
}

interface WorkerState {
  ref: RemoteWorkerRef;
  awaiting: AwaitingReport | null;
  persistence: Promise<void>;
  reporting: Promise<void> | null;
  delivery: ReportDelivery | undefined;
}

interface PollTimer {
  dueAt: number;
  handle: unknown;
  devices: Set<DevicePoll>;
}

interface WarnThrottleBucket {
  lastWarnAt: number;
  suppressed: number;
}

interface DevicePoll {
  deviceId: string;
  workers: Set<WorkerBinding>;
  timer?: PollTimer;
  polling: boolean;
  reachable: boolean;
  reconnected: boolean;
  consecutiveFailures: number;
  retryAt?: number;
  warnBuckets: Map<string, WarnThrottleBucket>;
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
  const pollTimeMs = deps.monotonicNow ?? (() => Math.floor(performance.now()));
  const workers = new Map<string, WorkerBinding>();
  const devices = new Map<string, DevicePoll>();
  const timers = new Map<number, PollTimer>();
  let stopped = false;

  const activeBinding = (proxySessionId: string) =>
    !stopped && deps.isOwnerCurrent?.() !== false ? workers.get(proxySessionId) : undefined;

  const current = (state: WorkerState) =>
    activeBinding(state.ref.proxySessionId)?.worker === state;

  const currentBinding = (binding: WorkerBinding) =>
    activeBinding(binding.worker.ref.proxySessionId) === binding;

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

  function setReachable(deviceId: string, reachable: boolean): boolean {
    const device = devices.get(deviceId);
    if (!device) return false;
    if (reachable) {
      device.retryAt = undefined;
      device.consecutiveFailures = 0;
      device.warnBuckets.clear();
    }
    if (device.reachable === reachable) return false;
    device.reachable = reachable;
    deps.log.info('orca remote worker device reachability changed', { deviceId, reachable });
    const leads = new Set([...device.workers].map(({ worker }) => worker.ref.leadSessionId));
    for (const lead of leads) deps.onWorkerStateChanged(lead);
    return true;
  }

  function pollIntervalMs(device: DevicePoll): number {
    const hasAwaiting = [...device.workers].some(({ worker }) => worker.awaiting);
    const failures = device.consecutiveFailures;
    if (failures <= 0) {
      return hasAwaiting ? REMOTE_WORKER_FAST_POLL_MS : REMOTE_WORKER_IDLE_POLL_MS;
    }
    if (hasAwaiting) {
      return Math.min(
        REMOTE_WORKER_IDLE_POLL_MS,
        REMOTE_WORKER_FAST_POLL_MS * 2 ** Math.min(failures, 4),
      );
    }
    return Math.min(
      REMOTE_WORKER_OFFLINE_IDLE_POLL_MS,
      REMOTE_WORKER_IDLE_POLL_MS * 2 ** Math.min(failures - 1, 4),
    );
  }

  function recordDevicePollFailure(
    ds: DevicePoll,
    stage: 'list-active' | 'report-check',
    err: unknown,
  ): void {
    const { deviceId } = ds;
    ds.consecutiveFailures += 1;
    ds.retryAt = pollTimeMs() + pollIntervalMs(ds);
    const now = deps.now();
    const code = controlledPollErrorCode(err);
    const key = `${stage}:${code}`;
    let bucket = ds.warnBuckets.get(key);
    if (!bucket) {
      bucket = { lastWarnAt: -Infinity, suppressed: 0 };
      ds.warnBuckets.set(key, bucket);
    }
    if (now - bucket.lastWarnAt >= REMOTE_WORKER_POLL_FAIL_LOG_COOLDOWN_MS) {
      deps.log.warn('orca remote worker: poll failed', {
        deviceId,
        stage,
        code,
        ...(bucket.suppressed > 0 ? { suppressed: bucket.suppressed } : {}),
      });
      bucket.lastWarnAt = now;
      bucket.suppressed = 0;
      return;
    }
    bucket.suppressed += 1;
  }

  function clearTimer(device: DevicePoll): void {
    const timer = device.timer;
    if (!timer) return;
    device.timer = undefined;
    timer.devices.delete(device);
    if (timer.devices.size || timers.get(timer.dueAt) !== timer) return;
    timers.delete(timer.dueAt);
    deps.clearTimeout(timer.handle);
  }

  function timerFor(dueAt: number, delay: number): PollTimer {
    const existing = timers.get(dueAt);
    if (existing) return existing;
    const timer: PollTimer = {
      dueAt,
      devices: new Set(),
      handle: deps.setTimeout(() => {
        if (timers.get(dueAt) !== timer) return;
        timers.delete(dueAt);
        for (const device of timer.devices) {
          device.timer = undefined;
          void poll(device);
        }
      }, delay),
    };
    timers.set(dueAt, timer);
    return timer;
  }

  function currentDevice(device: DevicePoll): boolean {
    return !stopped && devices.get(device.deviceId) === device && deps.isOwnerCurrent?.() !== false;
  }

  function schedule(deviceId: string): void {
    const device = devices.get(deviceId);
    if (!device || device.polling || !currentDevice(device)) return;
    const now = pollTimeMs();
    const states = [...device.workers];
    let delay = pollIntervalMs(device);
    if (device.retryAt !== undefined) {
      device.retryAt = Math.min(device.retryAt, now + delay);
      delay = Math.max(0, device.retryAt - now);
      if (states.some(({ worker }) => worker.delivery)) delay = Math.min(delay, REMOTE_WORKER_FAST_POLL_MS);
    }
    if (device.reconnected) delay = 0;
    const dueAt = now + delay;
    if (device.timer && device.timer.dueAt <= dueAt) return;
    clearTimer(device);
    device.timer = timerFor(dueAt, delay);
    device.timer.devices.add(device);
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
      'turnInProgress' | 'autoResumePending' | 'usageLimitWait' | 'pendingQueue' | 'recovery' | 'error' | 'queueHoldPerMessage'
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
      blockedHead: recovery?.kind === 'queue-head' && queueRowAtFront(pendingQueue, recovery.clientId, projection?.queueHoldPerMessage === true)
        && /^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED): \[SUBSCRIPTION_ACCOUNT_UNAVAILABLE\]/.test(projection?.error ?? '')
        && states[clientIds.indexOf(recovery.clientId)] === 'pending' ? recovery.clientId : undefined,
      dispatchedInput: projection?.dispatchedInput,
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
        const meta = item.agentMeta as { parentUuid?: unknown; autoResume?: unknown; delivery?: unknown } | null;
        if (meta?.parentUuid) continue;
        if (item.role === 'assistant' && typeof item.id === 'string' && !scan.reply) {
          scan.reply = { id: item.id, text: textOf(item.content).slice(-MAX_REPORT_CHARS) };
        } else if (item.role === 'user') {
          if (meta?.autoResume === true) continue;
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
          if (meta?.delivery === 'steer') continue;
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
    binding: WorkerBinding,
    turn: RemoteWorkerTurnEnd,
    messageId: string | null,
    awaiting: AwaitingReport,
    inputClientIds: string[],
    senderMessageClientId?: string,
  ) {
    const { worker: state } = binding;
    if (!currentBinding(binding) || state.awaiting !== awaiting) return;
    const { ref } = state;
    const pendingIds = awaiting.clientIds;
    binding.inTurn = false;
    const settled = await awaiting.terminalHandler!(turn, {
      proxySessionId: ref.proxySessionId, inputClientIds: [...inputClientIds],
      ...(messageId ? { messageId } : {}),
      ...(senderMessageClientId ? { senderMessageClientId } : {}),
    });
    if (!settled || !currentBinding(binding) || state.ref !== ref || state.awaiting !== awaiting ||
        awaiting.clientIds !== pendingIds || state.delivery) return;
    await persist(state, awaiting, messageId ?? undefined);
    deps.onWorkerStateChanged(state.ref.leadSessionId);
  }

  async function checkAwaiting(binding: WorkerBinding, running: boolean): Promise<void> {
    const { worker: state } = binding;
    const awaiting = state.awaiting;
    if (!awaiting?.terminalHandler) return;
    const pendingIds = awaiting.clientIds;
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
    const { ref } = state;
    const isCurrent = () => currentBinding(binding) && state.ref === ref &&
      state.awaiting === awaiting && awaiting.clientIds === pendingIds;
    const readDeliveryOrFinishMissingSession = async () => {
      try {
        return await readDelivery(ref, clientIds);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== `[NOT_FOUND] Session ${ref.remoteSessionId} not found`) throw error;
        if (isCurrent() && !state.delivery && !state.reporting) {
          await finishTurn(binding, {
            status: 'error',
            finalText: '',
            diagnostic: `${deps.deviceName(ref.deviceId)} 上的 Worker 任务已不存在，无法确认执行结果。消息没有重新发送。`,
          }, null, awaiting, clientIds);
        }
        return null;
      }
    };
    const delivery = await readDeliveryOrFinishMissingSession();
    if (!delivery || !isCurrent()) return;
    if (delivery.waitingForTurn) {
      awaiting.historyScan = null;
      awaiting.missingReplyPolls = 0;
      return;
    }
    const blocked = delivery.blockedHead;
    if (blocked && (binding.blockedNotice?.clientId !== blocked || binding.blockedNotice.retryAt <= deps.now())) {
      const notice = { clientId: blocked, retryAt: deps.now() + 60_000 };
      binding.blockedNotice = notice;
      const noticeId = `orca-blocked:${blocked}`;
      const receipt = await deps.readLeadReportReceipt(state.ref.leadSessionId, noticeId);
      if (!isCurrent()) return;
      const message = `运行设备上的订阅账号不可用，派活消息 ${blocked} 仍在 Worker 队首。可在本机打开该 Worker 的任务，重试原消息或撤回它，让后续消息继续。`;
      if (receipt !== 'unknown' || await deps.notifyBlockedInput(state.ref, noticeId, message, isCurrent)) {
        notice.retryAt = Infinity;
      }
      if (!isCurrent()) return;
    }
    const { states } = delivery;
    if (states.some((value) => value === 'pending')) return;
    if (states.every((value) => value === 'removed')) {
      await finishTurn(
        binding,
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
      clientIds.filter((_, index) => states[index] !== 'removed'),
      scan,
    );
    if (!isCurrent()) return;
    const latest = await readDeliveryOrFinishMissingSession();
    if (!latest || !isCurrent()) return;
    if (latest.waitingForTurn || latest.states.some((value, index) => value !== states[index])) {
      awaiting.historyScan = null;
      awaiting.missingReplyPolls = 0;
      return;
    }
    if (!last.complete) return;
    awaiting.historyScan = null;
    const messageId = last.id !== awaiting.baselineMessageId && last.id !== state.ref.lastBridgedMessageId
      ? last.id : null;
    if (!messageId) {
      awaiting.missingReplyPolls += 1;
      if (!last.terminalError && awaiting.missingReplyPolls < MISSING_REPLY_POLLS) return;
    }
    const turn: RemoteWorkerTurnEnd = messageId
      ? { status: last.terminalError ? 'error' : 'done', finalText: last.text }
      : {
        status: 'error',
        finalText: '',
        diagnostic: states.some((value) => value === 'unknown')
          ? `无法确认派给 ${deps.deviceName(state.ref.deviceId)} 的消息是否执行，请检查运行设备上的任务。消息没有重新发送。`
          : last.terminalError
            ? `Worker 在 ${deps.deviceName(state.ref.deviceId)} 上异常结束，没有产生回复。`
            : `Worker 在 ${deps.deviceName(state.ref.deviceId)} 上本轮结束，但没有产生回复。`,
      };
    await finishTurn(binding, turn, messageId, awaiting, clientIds, last.senderMessageClientId);
  }

  async function pollDevice(device: DevicePoll, force: boolean): Promise<void> {
    const { deviceId } = device;
    const states = [...device.workers];
    for (const binding of states) {
      const { worker: state } = binding;
      if (!currentBinding(binding) || !state.delivery || state.reporting) continue;
      try { await withReportLock(state, () => reconcileReportDelivery(state)); }
      catch (error) {
        if (currentBinding(binding)) deps.log.warn('orca remote worker: report reconciliation failed', {
          workerId: state.ref.workerId, err: errorMessage(error),
        });
      }
    }
    if (!states.some(currentBinding)) return;
    if (!force && !device.reconnected && device.retryAt !== undefined && pollTimeMs() < device.retryAt) return;
    device.reconnected = false;
    let active: Map<string, boolean>;
    let identities: Map<string, OrcaRemoteWorkerModelIdentity | undefined>;
    try {
      const result = (await deps.invoke(deviceId, 'maker:list-active', [
        { summary: true, snapshotVersion: 2, orcaWorkerModelSessionIds: states.map(({ worker }) => worker.ref.remoteSessionId) },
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
      if (!states.some(currentBinding)) return;
    } catch (err) {
      if (!states.some(currentBinding)) return;
      if (deviceUnreachable(err)) setReachable(deviceId, false);
      recordDevicePollFailure(device, 'list-active', err);
      return;
    }
    let deviceUnreachableInChecks = false;
    for (const binding of states) {
      const { worker: state } = binding;
      if (!currentBinding(binding)) continue;
      if (binding.workingDir === null) await readWorkingDir(binding);
      if (!currentBinding(binding)) continue;
      const running = active.get(state.ref.remoteSessionId) === true;
      const identity = identities.get(state.ref.remoteSessionId);
      const changed = running !== binding.inTurn || JSON.stringify(identity) !== JSON.stringify(binding.modelIdentity);
      binding.modelIdentity = identity;
      binding.inTurn = running;
      let reachabilityNotified = false;
      try {
        await checkAwaiting(binding, running);
      } catch (err) {
        if (!currentBinding(binding)) continue;
        if (deviceUnreachable(err)) {
          if (!deviceUnreachableInChecks) {
            deviceUnreachableInChecks = true;
            reachabilityNotified = setReachable(deviceId, false);
            recordDevicePollFailure(device, 'report-check', err);
          }
        } else {
          deps.log.warn('orca remote worker: report check failed', {
            workerId: state.ref.workerId,
            code: controlledPollErrorCode(err),
          });
        }
      }
      if (changed && !reachabilityNotified && currentBinding(binding)) deps.onWorkerStateChanged(state.ref.leadSessionId);
    }
    if (!deviceUnreachableInChecks && states.some(currentBinding)) setReachable(deviceId, true);
  }

  async function readWorkingDir(binding: WorkerBinding): Promise<void> {
    const { worker: state } = binding;
    try {
      const row = (await deps.invoke(state.ref.deviceId, 'local-db:sessions:get', [
        state.ref.remoteSessionId,
      ])) as RemoteSessionRow | null;
      if (currentBinding(binding) && typeof row?.workingDir === 'string' && row.workingDir) {
        binding.workingDir = row.workingDir;
        deps.onWorkerStateChanged(state.ref.leadSessionId);
      }
    } catch {
    }
  }

  async function poll(device: DevicePoll, force = false): Promise<void> {
    if (device.polling || !currentDevice(device)) return;
    clearTimer(device);
    device.polling = true;
    try {
      await pollDevice(device, force);
    } finally {
      device.polling = false;
      if (device.reachable) device.reconnected = false;
      if (devices.get(device.deviceId) === device) {
        if (device.workers.size) schedule(device.deviceId);
        else devices.delete(device.deviceId);
      }
    }
  }

  function untrack(proxySessionId: string): void {
    const binding = workers.get(proxySessionId);
    if (!binding) return;
    const { worker: state } = binding;
    workers.delete(proxySessionId);
    const device = devices.get(state.ref.deviceId);
    if (!device) return;
    device.workers.delete(binding);
    if (!device.workers.size) {
      clearTimer(device);
      if (!device.polling) devices.delete(device.deviceId);
    } else if (state.awaiting && device.retryAt === undefined && ![...device.workers].some(({ worker }) => worker.awaiting)) {
      clearTimer(device);
      schedule(device.deviceId);
    }
    if (binding.inTurn) deps.onWorkerStateChanged(state.ref.leadSessionId);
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
    const state = workers.get(proxySessionId)?.worker;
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
          if (markWorkerDone && delivery?.kind !== 'automatic') {
            await deps.saveReport(state.ref.workerId, next, delivery?.messageId, true);
          } else if (delivery?.messageId) {
            await deps.saveReport(state.ref.workerId, next, delivery.messageId);
          } else await deps.saveReport(state.ref.workerId, next);
          if (!current(state)) return false;
          if (state.delivery === delivery) state.delivery = undefined;
          if (delivery?.messageId) state.ref = { ...state.ref, lastBridgedMessageId: delivery.messageId };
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
      await deps.saveReport(state.ref.workerId, {
        clientIds: pending.clientIds.filter(id => !superseded.has(id)),
        baselineMessageId: pending.baselineMessageId, delivery,
      });
      if (!current(state)) return;
      state.delivery = delivery;
      state.awaiting = pruneReportedInputs(state.awaiting, superseded);
      schedule(state.ref.deviceId);
    });
    state.persistence = write;
    await write;
  }

  async function runReportDelivery<T>(
    proxySessionId: string, inputClientIds: readonly string[],
    deliver: (clientId: string, onRejected: () => void) => Promise<T>, isAccepted: (result: T) => boolean,
    automatic?: { messageId?: string; alreadyReported: T },
  ): Promise<T> {
    const state = workers.get(proxySessionId)?.worker;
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
      const previous = workers.get(ref.proxySessionId);
      const existing = previous?.worker;
      const sameWorker = existing && existing.ref.workerId === ref.workerId &&
        existing.ref.teamId === ref.teamId && existing.ref.leadSessionId === ref.leadSessionId &&
        existing.ref.remoteSessionId === ref.remoteSessionId;
      if (previous && sameWorker && existing.ref.deviceId === ref.deviceId) {
        existing.ref = ref;
        if (opts.workingDir) previous.workingDir = opts.workingDir;
        return;
      }
      if (existing) untrack(ref.proxySessionId);
      let device = devices.get(ref.deviceId);
      if (!device) {
        device = {
          deviceId: ref.deviceId, workers: new Set(), polling: false, reachable: true, reconnected: false,
          consecutiveFailures: 0, warnBuckets: new Map(),
        };
        devices.set(ref.deviceId, device);
      }
      const worker: WorkerState = sameWorker ? existing : {
        ref,
        persistence: Promise.resolve(),
        reporting: null,
        delivery: ref.pendingReport?.delivery,
        awaiting: ref.pendingReport ? {
          ...ref.pendingReport,
          startedNotified: false,
          terminalHandler: deps.captureTurnEnded(ref.proxySessionId),
          previous: null,
          historyScan: null,
          missingReplyPolls: 0,
        } : null,
      };
      if (sameWorker) {
        worker.ref = ref;
        if (worker.awaiting) {
          worker.awaiting.historyScan = null;
          worker.awaiting.missingReplyPolls = 0;
        }
      }
      const binding: WorkerBinding = { worker, inTurn: false, workingDir: opts.workingDir || null };
      workers.set(ref.proxySessionId, binding);
      device.workers.add(binding);
      schedule(ref.deviceId);
    },

    untrack,

    deviceOnline(deviceId: string): void {
      const device = devices.get(deviceId);
      if (!device || !currentDevice(device) || (device.reachable && !device.polling)) return;
      device.reconnected = true;
      schedule(deviceId);
    },

    isRemote(proxySessionId: string): boolean {
      return workers.has(proxySessionId);
    },

    get(proxySessionId: string): RemoteWorkerRef | null {
      return workers.get(proxySessionId)?.worker.ref ?? null;
    },

    isTurnRunning(proxySessionId: string): boolean {
      return workers.get(proxySessionId)?.inTurn ?? false;
    },

    hasPendingReport(proxySessionId: string): boolean {
      return workers.get(proxySessionId)?.worker.awaiting != null;
    },

    modelIdentity(proxySessionId: string): OrcaRemoteWorkerModelIdentity | undefined {
      return workers.get(proxySessionId)?.modelIdentity;
    },

    workingDir(proxySessionId: string): string | null {
      return workers.get(proxySessionId)?.workingDir ?? null;
    },

    runningLeadSessionIds(): string[] {
      return [...workers.values()].flatMap(({ inTurn, worker: { ref } }) =>
        inTurn && devices.get(ref.deviceId)?.reachable !== false ? [ref.leadSessionId] : []);
    },

    isReachable(proxySessionId: string): boolean {
      const state = workers.get(proxySessionId)?.worker;
      return state ? devices.get(state.ref.deviceId)?.reachable !== false : true;
    },

    async dispatch(params: {
      proxySessionId: string;
      rawContent: string;
      clientId: string;
      initialTask?: boolean;
      senderMessageClientId?: string;
      beforeEnqueue?: () => void | Promise<void>;
    }): Promise<RemoteWorkerDispatchResult> {
      const binding = workers.get(params.proxySessionId);
      if (!binding)
        return { ok: false, code: 'SESSION_NOT_FOUND', message: 'remote worker is not tracked' };
      const { worker: state } = binding;
      const { ref } = state;
      const deviceName = deps.deviceName(ref.deviceId);
      let prepared: AwaitingReport | null = null;
      const pendingDispatch = () => current(state) && state.awaiting === prepared;
      let acceptedCheckFailed = false;
      try {
        const row = (await deps.invoke(ref.deviceId, 'local-db:sessions:get', [
          ref.remoteSessionId,
        ])) as (RemoteSessionRow & { status?: unknown }) | null;
        if (typeof row?.workingDir === 'string' && row.workingDir)
          binding.workingDir = row.workingDir;
        if (!row || row.orcaRemoteLead?.releasedAt !== undefined || (row.status !== undefined && row.status !== 'active')) {
          return {
            ok: false,
            code: 'SESSION_NOT_FOUND',
            message: `Worker 在 ${deviceName} 上的任务已不存在或已归档，消息没有发出。`,
          };
        }
        const baseline = state.awaiting?.baselineMessageId ?? (await lastAssistantMessage(ref)).id;
        if (!currentBinding(binding)) throw new Error('remote worker owner changed');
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
        await persist(state);
        if (!currentBinding(binding)) throw new Error('remote worker owner changed');
        try {
          await params.beforeEnqueue?.();
        } catch (err) {
          acceptedCheckFailed = true;
          throw err;
        }
        if (!currentBinding(binding) || state.awaiting !== prepared)
          throw new Error('remote worker owner or dispatch changed');
        const resolveReceipt = async (fallback: 'queued' | 'unknown', delivery?: Awaited<ReturnType<typeof readDelivery>> | null): Promise<RemoteWorkerDispatchResult> => {
          if (!currentBinding(binding)) {
            if (pendingDispatch()) return { ok: true, mode: fallback, agentKind: createOpts.agentKind };
            return { ok: false, code: 'SEND_FAILED', message: 'remote worker owner changed' };
          }
          if (pendingDispatch()) {
            if (fallback === 'queued' || delivery != null) setReachable(ref.deviceId, true);
            schedule(ref.deviceId);
          }
          if (params.initialTask) {
            const snapshot = delivery === undefined
              ? await readDelivery(ref, [params.clientId]).catch(() => null)
              : delivery;
            const started = snapshot?.dispatchedInput;
            const kind = started?.agentKind;
            if (started?.clientId === params.clientId && (kind === 'claude-code' || kind === 'codex' || kind === 'pi')) {
              return { ok: true, mode: 'dispatched', agentKind: kind };
            }
            if (fallback === 'queued') return { ok: true, mode: 'queued', agentKind: createOpts.agentKind };
          }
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
          }
          return { ok: true, mode: fallback, agentKind: createOpts.agentKind };
        };
        try {
          await deps.invoke(ref.deviceId, 'maker:input:enqueue', [ref.remoteSessionId, item]);
        } catch (err) {
          if (
            errorCode(err) === 'INVOKE_TIMEOUT' || errorCode(err) === 'DELIVERY_UNKNOWN' ||
            (err as { inFlight?: unknown })?.inFlight === true
          ) {
            const delivery = await readDelivery(ref, [params.clientId]).catch(() => null);
            const delivered = delivery?.states[0] ?? 'unknown';
            if (delivered === 'pending' || delivered === 'accepted') return resolveReceipt('queued', delivery);
            if (delivered !== 'removed') return resolveReceipt('unknown', delivery);
          }
          throw err;
        }
        return resolveReceipt('queued');
      } catch (err) {
        if (prepared && pendingDispatch()) {
          state.awaiting = prepared.previous;
          await persist(state).catch((persistError) =>
            deps.log.warn('orca remote worker: rollback persistence failed', {
              workerId: ref.workerId,
              err: errorMessage(persistError),
            }),
          );
        }
        if (acceptedCheckFailed) throw err;
        if (!currentBinding(binding))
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

    confirmDispatchAccepted(proxySessionId: string, clientId: string): void {
      const awaiting = workers.get(proxySessionId)?.worker.awaiting;
      if (!awaiting || awaiting.clientIds.at(-1) !== clientId) return;
      awaiting.terminalHandler = deps.captureTurnEnded(proxySessionId);
      awaiting.previous = null;
    },

    captureReportSettlement,
    runReportDelivery,

    async rejectDispatchAcceptance(proxySessionId: string, clientId: string): Promise<void> {
      const state = workers.get(proxySessionId)?.worker;
      if (!state?.awaiting || state.awaiting.clientIds.at(-1) !== clientId) return;
      state.awaiting = state.awaiting.previous;
      await persist(state);
      if (current(state)) schedule(state.ref.deviceId);
    },

    async latestReply(proxySessionId: string): Promise<string> {
      const binding = workers.get(proxySessionId);
      if (!binding) return '';
      try {
        return (await lastAssistantMessage(binding.worker.ref)).text;
      } catch (err) {
        if (currentBinding(binding) && deviceUnreachable(err)) setReachable(binding.worker.ref.deviceId, false);
        return '';
      }
    },

    async abort(proxySessionId: string): Promise<boolean> {
      const binding = workers.get(proxySessionId);
      if (!binding) return false;
      try {
        await deps.invoke(binding.worker.ref.deviceId, 'maker:abort-session', [binding.worker.ref.remoteSessionId]);
        return true;
      } catch (err) {
        if (currentBinding(binding) && deviceUnreachable(err)) setReachable(binding.worker.ref.deviceId, false);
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

    async pollNow(): Promise<void> {
      await Promise.all([...devices.values()].map(device => poll(device, true)));
    },

    reset(): void {
      for (const device of devices.values()) clearTimer(device);
      workers.clear();
      devices.clear();
      stopped = false;
    },

    stop(): void {
      stopped = true;
      for (const device of devices.values()) clearTimer(device);
    },
  };
}

export type OrcaRemoteWorkerRuntime = ReturnType<typeof createOrcaRemoteWorkerRuntime>;
