import { isScopedPeer, readOrcaWorkerModelIdentity } from '@cindy/device-link';
import { classifySyncErrorCode } from '@cindy/maker-shared/diagnostic-events';
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { createLogger } from '@/lib/logger';
import {
  isRemoteSessionSticky,
  orcaWorkflowsFor,
  orcaWorkflowsForDevice,
  subscribeOrcaWorkerChanged,
} from '@/lib/makerTransport';
import { extractIpcError } from '@/utils/ipcError';
import { isActiveWorkerStatus, type OrcaWorkerStatus } from '../../../../shared/orca-worker-status';
import { isOrcaWorkerPermissionMode, type OrcaWorkerPermissionMode } from '../../../../shared/orca-worker-permission-mode';

const log = createLogger('workerProjectionStore');

export interface WorkerBotIdentity {
  id: string;
  name: string;
  avatar: string;
  avatarColor: string;
}

export interface WorkerInfo {
  workerId: string;
  directCompletedAt?: number;
  createdAt?: string;
  teamId?: string;
  leadSessionId?: string;
  sessionId: string;
  workingDir?: string;
  worktreeBranch?: string;
  role: string;
  bot?: WorkerBotIdentity;
  agent: 'claude-code' | 'codex' | 'pi' | 'acp';
  providerId?: string;
  modelGroupRouteName?: string;
  model?: string;
  permissionMode?: OrcaWorkerPermissionMode;
  effort: string | null;
  label: string | null;
  status: OrcaWorkerStatus;
  focused: boolean;
  idleSince: string | null;
  agentDeviceId?: string;
  executionDevice?: WorkerExecutionDevice;
  executionDeviceUnresolved?: true;
}

export interface WorkerExecutionDevice {
  deviceId: string;
  remoteSessionId: string;
  deviceName: string | null;
  reachable: boolean | null;
  workingDir: string | null;
}

function mapExecutionDevice(raw: unknown): WorkerExecutionDevice | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.deviceId !== 'string' || typeof value.remoteSessionId !== 'string') {
    return undefined;
  }
  return {
    deviceId: value.deviceId,
    remoteSessionId: value.remoteSessionId,
    deviceName: typeof value.deviceName === 'string' && value.deviceName ? value.deviceName : null,
    reachable: typeof value.reachable === 'boolean' ? value.reachable : null,
    workingDir: typeof value.workingDir === 'string' && value.workingDir ? value.workingDir : null,
  };
}

export interface WorkersSnapshot {
  workers: WorkerInfo[];
  leadDeviceId?: string;
  softLimit: number;
  hardLimit: number;
  workerStatus: 'idle' | 'applied' | 'failed';
  requestId: number;
  updatedAt: number;
}

export interface WorkersRefreshResult {
  leadSessionId: string;
  requestId: number;
  status: 'applied' | 'failed';
  workers: WorkerInfo[];
}

export interface WorkerCreationRefreshResult {
  status: 'applied' | 'failed';
  workers: WorkerInfo[];
  hardLimit: number | null;
  softLimit?: number;
}

const DEFAULT_SOFT_LIMIT = 5;
const DEFAULT_HARD_LIMIT = 8;
const DEFAULT_SNAPSHOT: WorkersSnapshot = {
  workers: [],
  softLimit: DEFAULT_SOFT_LIMIT,
  hardLimit: DEFAULT_HARD_LIMIT,
  workerStatus: 'idle',
  requestId: 0,
  updatedAt: 0,
};
const DEFAULT_COALESCE_MS = 100;
const ACTIVE_REVALIDATE_FRESH_MS = 1_000;
const LOCAL_BATCH_CHUNK_SIZE = 200;
const MAX_SETTINGS_PEER_STATES = 256;
export const SETTINGS_DENIAL_COOLDOWN_MS = 5 * 60_000;
const DETERMINISTIC_SETTINGS_DENIAL_CODES: ReadonlySet<string> = new Set([
  'PERMISSION_DENIED',
  'ACCESS_REVOKED',
  'DEVICE_LINK_ACCESS_REVOKED',
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'UNSUPPORTED_CAPABILITY',
]);

const deniedSettingsUntil = new Map<string, number>();
interface SettingsSettlement {
  ticket: number;
  barrier: number;
}

const settledSettingsTicket = new Map<string, SettingsSettlement>();
const lastSettingsFailureTag = new Map<string, string>();
const settingsReadsInFlight = new Map<string, number>();
let settingsTicketCounter = 0;
let settledSettingsFloor: SettingsSettlement = { ticket: 0, barrier: 0 };
let observedSettingsDeviceLink: unknown;
let detachSettingsLinkWatch: (() => void) | null = null;

function setBoundedPeerEntry<T>(
  map: Map<string, T>,
  deviceId: string,
  value: T,
  canEvict?: (evictedDeviceId: string) => boolean,
): void {
  if (map.has(deviceId)) {
    map.delete(deviceId);
  } else if (map.size >= MAX_SETTINGS_PEER_STATES) {
    for (const key of map.keys()) {
      if (canEvict && !canEvict(key)) continue;
      map.delete(key);
      break;
    }
  }
  map.set(deviceId, value);
}

function getSettingsSettlement(deviceId: string): SettingsSettlement {
  return settledSettingsTicket.get(deviceId) ?? settledSettingsFloor;
}

function settleSettingsPeer(deviceId: string, ticket: number, blocksOlderSuccess: boolean): void {
  const current = getSettingsSettlement(deviceId);
  const next: SettingsSettlement = {
    ticket: Math.max(current.ticket, ticket),
    barrier: blocksOlderSuccess ? Math.max(current.barrier, ticket) : current.barrier,
  };
  setBoundedPeerEntry(
    settledSettingsTicket,
    deviceId,
    next,
    (candidate) => !settingsReadsInFlight.has(candidate),
  );
}

function invalidateSettingsPeer(deviceId: string): void {
  if (!deviceId) return;
  settingsTicketCounter += 1;
  settleSettingsPeer(deviceId, settingsTicketCounter, true);
  deniedSettingsUntil.delete(deviceId);
  lastSettingsFailureTag.delete(deviceId);
}

function resetAllSettingsPeers(): void {
  settingsTicketCounter += 1;
  settledSettingsFloor = { ticket: settingsTicketCounter, barrier: settingsTicketCounter };
  settledSettingsTicket.clear();
  deniedSettingsUntil.clear();
  lastSettingsFailureTag.clear();
}

function resetSettingsPeerWatch(): void {
  detachSettingsLinkWatch?.();
  detachSettingsLinkWatch = null;
  observedSettingsDeviceLink = undefined;
  resetAllSettingsPeers();
}

function syncDeviceLinkWatch(): void {
  const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (observedSettingsDeviceLink === api) return;
  detachSettingsLinkWatch?.();
  detachSettingsLinkWatch = null;
  observedSettingsDeviceLink = api;
  if (!api) return;
  const offs = [
    api.onPeerLinkReopened?.((payload) => {
      if (observedSettingsDeviceLink !== api) return;
      if (payload?.deviceId) invalidateSettingsPeer(payload.deviceId);
    }),
    api.onPeerLinkReset?.((payload) => {
      if (observedSettingsDeviceLink !== api) return;
      if (payload?.deviceId) invalidateSettingsPeer(payload.deviceId);
    }),
    api.onControlTargetChanged?.((payload) => {
      if (observedSettingsDeviceLink !== api) return;
      if (payload?.deviceId) invalidateSettingsPeer(payload.deviceId);
    }),
    api.onStatusChanged?.((payload) => {
      if (observedSettingsDeviceLink !== api) return;
      if (payload?.status !== 'online') resetAllSettingsPeers();
      rereadStandbyRejectedLeads(payload?.status === 'online', payload?.directDataDeviceIds ?? []);
    }),
    api.onOwnershipChanged?.(() => {
      if (observedSettingsDeviceLink !== api) return;
      resetAllSettingsPeers();
    }),
  ];
  detachSettingsLinkWatch = () => {
    for (const off of offs) off?.();
  };
}

subscribeDataOwnerGeneration(() => {
  resetAllSettingsPeers();
});

function isSettingsPeerCoolingDown(deviceId: string): boolean {
  const until = deniedSettingsUntil.get(deviceId);
  if (until === undefined) return false;
  if (nowMs() >= until) {
    deniedSettingsUntil.delete(deviceId);
    return false;
  }
  return true;
}

function isSettingsSuccessCurrent(
  deviceId: string,
  ownerGen: DataOwnerGeneration,
  ticket: number,
): boolean {
  return isDataOwnerGenerationCurrent(ownerGen) && ticket > getSettingsSettlement(deviceId).barrier;
}

function isSettingsDenialCurrent(
  deviceId: string,
  ownerGen: DataOwnerGeneration,
  ticket: number,
): boolean {
  return isDataOwnerGenerationCurrent(ownerGen) && ticket > getSettingsSettlement(deviceId).ticket;
}

function classifySettingsError(error: unknown): { code: string; denied: boolean } {
  const ipcCode = extractIpcError(error)?.code;
  const objCode =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  const rawCode = ipcCode ?? objCode;
  const denied = rawCode !== undefined && DETERMINISTIC_SETTINGS_DENIAL_CODES.has(rawCode);
  const rawText = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
  const code = rawCode ?? classifySyncErrorCode(rawText, rawCode);
  return { code, denied };
}

function markSettingsPeerSucceeded(deviceId: string, ticket: number): void {
  if (ticket > getSettingsSettlement(deviceId).ticket) {
    deniedSettingsUntil.delete(deviceId);
    lastSettingsFailureTag.delete(deviceId);
  }
  settleSettingsPeer(deviceId, ticket, false);
}

export async function readCollaborationSettingsForDevice(
  deviceId: string | null | undefined,
  read: () => Promise<unknown>,
  options?: { respectDenialCooldown?: boolean },
): Promise<unknown> {
  if (deviceId && isScopedPeer(deviceId)) return null;
  if (deviceId) {
    syncDeviceLinkWatch();
    if (options?.respectDenialCooldown && isSettingsPeerCoolingDown(deviceId)) return null;
  }
  const ownerGen = getDataOwnerGeneration();
  const ticket = deviceId ? (settingsTicketCounter += 1) : 0;
  const failureKey = deviceId ?? '__local__';
  if (deviceId) settingsReadsInFlight.set(deviceId, (settingsReadsInFlight.get(deviceId) ?? 0) + 1);
  try {
    const result = await read();
    if (deviceId) {
      if (!isSettingsSuccessCurrent(deviceId, ownerGen, ticket)) return null;
      markSettingsPeerSucceeded(deviceId, ticket);
      return result;
    }
    if (!isDataOwnerGenerationCurrent(ownerGen)) return null;
    lastSettingsFailureTag.delete(failureKey);
    return result;
  } catch (error) {
    const { code, denied } = classifySettingsError(error);
    const shouldRecord = !deviceId
      ? isDataOwnerGenerationCurrent(ownerGen)
      : isSettingsDenialCurrent(deviceId, ownerGen, ticket);
    if (shouldRecord) {
      if (deviceId && denied) {
        settleSettingsPeer(deviceId, ticket, true);
        setBoundedPeerEntry(deniedSettingsUntil, deviceId, nowMs() + SETTINGS_DENIAL_COOLDOWN_MS);
      }
      const failureTag = `${denied ? 'denied' : 'transient'}:${code}`;
      if (lastSettingsFailureTag.get(failureKey) !== failureTag) {
        setBoundedPeerEntry(lastSettingsFailureTag, failureKey, failureTag);
        log.warn('getCollaborationSettings failed', {
          ...(deviceId ? { deviceId } : {}),
          code,
          denied: Boolean(deviceId && denied),
        });
      }
    }
    return null;
  } finally {
    if (deviceId) {
      const remaining = (settingsReadsInFlight.get(deviceId) ?? 1) - 1;
      if (remaining > 0) settingsReadsInFlight.set(deviceId, remaining);
      else settingsReadsInFlight.delete(deviceId);
    }
  }
}

interface LeadEntry {
  snapshot: WorkersSnapshot;
  listeners: Set<() => void>;
  ownerCount: number;
  unsubscribe: (() => void) | null;
  requestSeq: number;
  settingsSeq: number;
  settingsEpoch: number;
  settingsAppliedSeq: number;
  inFlight: Promise<WorkersRefreshResult> | null;
  queuedRefresh: QueuedRefresh | null;
  authoritativeWaiters: Set<(value: WorkersRefreshResult) => void>;
  rejectedByStandby: boolean;
  standbyRereadRequestId: number | null;
  settingsInFlight: Promise<WorkerSettingsRefreshResult> | null;
  settingsInFlightPassive: boolean;
  settingsDeviceId: string | undefined;
  workersUpdatedAt: number;
  settingsUpdatedAt: number;
}

interface QueuedRefresh {
  current?: () => boolean;
  promise: Promise<WorkersRefreshResult>;
  resolve: (value: WorkersRefreshResult) => void;
  timer: number | null;
  ready: boolean;
}

interface WorkerSettingsRefreshResult {
  status: 'applied' | 'failed';
  hardLimit: number | null;
  softLimit?: number;
}

interface LocalBatchItem {
  current?: () => boolean;
  leadSessionId: string;
  requestId: number;
  entry: LeadEntry;
  resolve: (value: WorkersRefreshResult) => void;
}

let coalesceMs = DEFAULT_COALESCE_MS;
const entries = new Map<string, LeadEntry>();
let globalVersion = 0;
const globalListeners = new Set<() => void>();
let localBatchTimer: number | null = null;
const localBatchQueue = new Map<string, LocalBatchItem>();

function nowMs(): number {
  return Date.now();
}

function scheduleTimer(cb: () => void, delayMs: number): number {
  return window.setTimeout(cb, delayMs);
}

function clearTimer(timer: number): void {
  window.clearTimeout(timer);
}

function stableLeadSessionIds(leadSessionIds: readonly string[]): string[] {
  return [...new Set(leadSessionIds)].sort();
}

function stableLeadSessionIdsKey(leadSessionIds: readonly string[]): string {
  return stableLeadSessionIds(leadSessionIds).join('\0');
}

function emitGlobal(): void {
  globalVersion += 1;
  for (const listener of globalListeners) listener();
}

function emitEntry(entry: LeadEntry): void {
  for (const listener of entry.listeners) listener();
  emitGlobal();
}

function getEntry(leadSessionId: string): LeadEntry {
  let entry = entries.get(leadSessionId);
  if (!entry) {
    entry = {
      snapshot: DEFAULT_SNAPSHOT,
      listeners: new Set(),
      ownerCount: 0,
      unsubscribe: null,
      requestSeq: 0,
      settingsSeq: 0,
      settingsEpoch: 0,
      settingsAppliedSeq: 0,
      inFlight: null,
      queuedRefresh: null,
      authoritativeWaiters: new Set(),
      rejectedByStandby: false,
      standbyRereadRequestId: null,
      settingsInFlight: null,
      settingsInFlightPassive: false,
      settingsDeviceId: undefined,
      workersUpdatedAt: 0,
      settingsUpdatedAt: 0,
    };
    entries.set(leadSessionId, entry);
  }
  return entry;
}

function mapWorkerBot(raw: unknown): WorkerBotIdentity | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !value.name) {
    return undefined;
  }
  return {
    id: value.id,
    name: value.name,
    avatar: typeof value.avatar === 'string' ? value.avatar : '🤖',
    avatarColor: typeof value.avatarColor === 'string' ? value.avatarColor : 'violet',
  };
}

function mapWorkerRecord(raw: Record<string, unknown>): WorkerInfo {
  const session = raw.session as Record<string, unknown> | undefined;
  const identity = readOrcaWorkerModelIdentity(raw.modelIdentity);
  const model = identity ?? session;
  const routeName = typeof model?.modelGroupRouteName === 'string' ? model.modelGroupRouteName : undefined;
  const modelId = typeof model?.model === 'string' ? model.model : undefined;
  const bot = mapWorkerBot(raw.bot);
  const executionDevice = mapExecutionDevice(raw.executionDevice);
  const permissionMode = !raw.executionDevice && isOrcaWorkerPermissionMode(session?.permissionMode)
    ? session.permissionMode : undefined;
  return {
    workerId: raw.id as string,
    ...(typeof raw.directCompletedAt === 'number' ? { directCompletedAt: raw.directCompletedAt } : {}),
    ...(typeof raw.createdAt === 'string' ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.teamId === 'string' && raw.teamId ? { teamId: raw.teamId } : {}),
    ...(typeof raw.leadSessionId === 'string' && raw.leadSessionId ? { leadSessionId: raw.leadSessionId } : {}),
    sessionId: raw.sessionId as string,
    ...(typeof session?.workingDir === 'string' && session.workingDir ? { workingDir: session.workingDir } : {}),
    ...(typeof raw.worktreeBranch === 'string' && raw.worktreeBranch ? { worktreeBranch: raw.worktreeBranch } : {}),
    role: (raw.role as string) ?? 'developer',
    ...(bot ? { bot } : {}),
    agent:
      model?.agentKind === 'codex' ? 'codex'
        : model?.agentKind === 'pi' ? 'pi'
          : model?.agentKind === 'acp' ? 'acp' : 'claude-code',
    ...(typeof model?.providerId === 'string'
      ? { providerId: model.providerId }
      : {}),
    ...(routeName ? { modelGroupRouteName: routeName } : {}),
    model: routeName && !modelId?.trim() ? undefined : modelId ?? 'claude-sonnet-4-6',
    ...(permissionMode ? { permissionMode } : {}),
    effort: (model?.effort as string | null) ?? null,
    label: (raw.label as string | null) ?? null,
    status: (raw.status as WorkerInfo['status']) ?? 'idle',
    focused: (raw.focused as boolean) ?? false,
    idleSince: (raw.idleSince as string | null) ?? null,
    ...(typeof model?.agentDeviceId === 'string' && model.agentDeviceId
      ? { agentDeviceId: model.agentDeviceId }
      : {}),
    ...(executionDevice ? { executionDevice } : raw.executionDevice ? { executionDeviceUnresolved: true as const } : {}),
  };
}

function sameWorkerBot(
  a: WorkerBotIdentity | undefined,
  b: WorkerBotIdentity | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.avatar === b.avatar &&
    a.avatarColor === b.avatarColor
  );
}

function sameExecutionDevice(
  a: WorkerExecutionDevice | undefined,
  b: WorkerExecutionDevice | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.deviceId === b.deviceId &&
    a.remoteSessionId === b.remoteSessionId &&
    a.deviceName === b.deviceName &&
    a.reachable === b.reachable &&
    a.workingDir === b.workingDir
  );
}

function sameWorkerInfo(a: WorkerInfo, b: WorkerInfo): boolean {
  return (
    a.workerId === b.workerId &&
    a.teamId === b.teamId &&
    a.leadSessionId === b.leadSessionId &&
    a.sessionId === b.sessionId &&
    a.role === b.role &&
    sameWorkerBot(a.bot, b.bot) &&
    a.agent === b.agent &&
    a.providerId === b.providerId &&
    a.modelGroupRouteName === b.modelGroupRouteName &&
    a.model === b.model &&
    a.permissionMode === b.permissionMode &&
    a.effort === b.effort &&
    a.label === b.label &&
    a.status === b.status &&
    a.focused === b.focused &&
    a.directCompletedAt === b.directCompletedAt &&
    a.idleSince === b.idleSince &&
    a.agentDeviceId === b.agentDeviceId &&
    a.executionDeviceUnresolved === b.executionDeviceUnresolved &&
    sameExecutionDevice(a.executionDevice, b.executionDevice)
  );
}

function sameWorkerList(a: readonly WorkerInfo[], b: readonly WorkerInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameWorkerInfo(a[i], b[i])) return false;
  }
  return true;
}

function writeWorkersSnapshot(
  leadSessionId: string,
  entry: LeadEntry,
  requestId: number,
  status: WorkersSnapshot['workerStatus'],
  workers: WorkerInfo[],
  leadDeviceId?: string,
): WorkersRefreshResult {
  const nextLeadDeviceId = status === 'applied' ? leadDeviceId : entry.snapshot.leadDeviceId;
  const timestamp = nowMs();
  entry.workersUpdatedAt = timestamp;
  if (
    entry.snapshot.workerStatus === status &&
    entry.snapshot.leadDeviceId === nextLeadDeviceId &&
    sameWorkerList(entry.snapshot.workers, workers)
  ) {
    return {
      leadSessionId,
      requestId,
      status: status === 'applied' ? 'applied' : 'failed',
      workers: entry.snapshot.workers,
    };
  }
  const membersChanged =
    !sameWorkerList(entry.snapshot.workers, workers) ||
    (workers.length > 0 && entry.snapshot.leadDeviceId !== nextLeadDeviceId);
  entry.snapshot = {
    ...entry.snapshot,
    workers,
    leadDeviceId: nextLeadDeviceId,
    workerStatus: status,
    requestId,
    updatedAt: timestamp,
  };
  for (const listener of entry.listeners) listener();
  if (membersChanged) emitGlobal();
  return { leadSessionId, requestId, status: status === 'applied' ? 'applied' : 'failed', workers };
}

function failedWorkersResult(leadSessionId: string, entry: LeadEntry): WorkersRefreshResult {
  return {
    leadSessionId,
    requestId: entry.requestSeq,
    status: 'failed',
    workers: entry.snapshot.workers,
  };
}

function resolveAuthoritativeWaiters(entry: LeadEntry, result: WorkersRefreshResult): void {
  if (entry.inFlight || entry.queuedRefresh || entry.authoritativeWaiters.size === 0) return;
  const waiters = [...entry.authoritativeWaiters];
  entry.authoritativeWaiters.clear();
  for (const resolve of waiters) resolve(result);
}

function maybeStartQueuedRefresh(leadSessionId: string, entry: LeadEntry): void {
  const queued = entry.queuedRefresh;
  if (!queued?.ready || entry.inFlight) return;
  entry.queuedRefresh = null;
  if (queued.timer !== null) clearTimer(queued.timer);
  if (queued.current && !queued.current()) {
    queued.resolve(failedWorkersResult(leadSessionId, entry));
    return;
  }
  const request = startLeadRequest(leadSessionId, entry, queued.current);
  void request.then(queued.resolve);
}

function finishLeadRequest(
  leadSessionId: string,
  entry: LeadEntry,
  request: Promise<WorkersRefreshResult>,
): void {
  void request.then((result) => {
    if (entry.inFlight !== request) return;
    entry.inFlight = null;
    maybeStartQueuedRefresh(leadSessionId, entry);
    resolveAuthoritativeWaiters(entry, result);
  });
}

function normalizeBatchResponse(
  response: unknown,
): Record<string, Array<Record<string, unknown>>> {
  if (!response || typeof response !== 'object') return {};
  return response as Record<string, Array<Record<string, unknown>>>;
}

function hasOwnKey(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function projectionWorkflowsFor(leadSessionId: string, deviceId: string | undefined) {
  return deviceId ? orcaWorkflowsForDevice(deviceId) : orcaWorkflowsFor(leadSessionId);
}

async function listLocalWorkersByLeads(
  leadSessionIds: readonly string[],
): Promise<Record<string, Array<Record<string, unknown>>>> {
  const batchApi = window.electronAPI.localDb.orcaWorkflows.listWorkersByLeads;
  if (!batchApi) {
    const rows = await Promise.all(
      leadSessionIds.map(async (leadSessionId) => {
        const workers = await window.electronAPI.localDb.orcaWorkflows.listWorkersByLead(
          leadSessionId,
        );
        return [
          leadSessionId,
          workers as unknown as Array<Record<string, unknown>>,
        ] as const;
      }),
    );
    return Object.fromEntries(rows);
  }

  const chunks: string[][] = [];
  for (let index = 0; index < leadSessionIds.length; index += LOCAL_BATCH_CHUNK_SIZE) {
    chunks.push(leadSessionIds.slice(index, index + LOCAL_BATCH_CHUNK_SIZE));
  }
  const responses = await Promise.all(chunks.map((chunk) => batchApi(chunk)));
  return Object.assign({}, ...responses.map(normalizeBatchResponse));
}

function flushLocalBatch(): void {
  localBatchTimer = null;
  const batch = [...localBatchQueue.values()].filter(item => {
    if (!item.current || item.current()) return true;
    item.resolve(failedWorkersResult(item.leadSessionId, item.entry));
    return false;
  });
  localBatchQueue.clear();
  if (batch.length === 0) return;
  const leadSessionIds = batch.map((item) => item.leadSessionId);
  const request = listLocalWorkersByLeads(leadSessionIds);
  void request
    .then((raw) => {
      const grouped = normalizeBatchResponse(raw);
      for (const item of batch) {
        if (item.entry.requestSeq !== item.requestId || (item.current && !item.current())) {
          item.resolve({
            leadSessionId: item.leadSessionId,
            requestId: item.entry.requestSeq,
            status: 'failed',
            workers: item.entry.snapshot.workers,
          });
        } else {
          const records = grouped[item.leadSessionId];
          if (!hasOwnKey(grouped, item.leadSessionId) || !Array.isArray(records)) {
            log.warn('listWorkersByLeads returned invalid lead entry', {
              leadSessionId: item.leadSessionId,
            });
            item.resolve(writeWorkersSnapshot(
              item.leadSessionId,
              item.entry,
              item.requestId,
              'failed',
              item.entry.snapshot.workers,
            ));
            continue;
          }
          const workers = records.map(mapWorkerRecord);
          item.resolve(writeWorkersSnapshot(
            item.leadSessionId,
            item.entry,
            item.requestId,
            'applied',
            workers,
          ));
        }
      }
    })
    .catch((err) => {
      log.warn('listWorkersByLeads failed', err instanceof Error ? err.message : String(err));
      for (const item of batch) {
        item.resolve(
          item.entry.requestSeq === item.requestId
            ? writeWorkersSnapshot(
                item.leadSessionId,
                item.entry,
                item.requestId,
                'failed',
                item.entry.snapshot.workers,
              )
            : failedWorkersResult(item.leadSessionId, item.entry),
        );
      }
    });
}

function enqueueLocalBatch(
  leadSessionId: string,
  entry: LeadEntry,
  requestId: number,
  current?: () => boolean,
): Promise<WorkersRefreshResult> {
  const request = new Promise<WorkersRefreshResult>((resolve) => {
    localBatchQueue.set(leadSessionId, { leadSessionId, requestId, entry, resolve, current });
    if (localBatchTimer === null) {
      localBatchTimer = scheduleTimer(flushLocalBatch, 0);
    }
  });
  entry.inFlight = request;
  finishLeadRequest(leadSessionId, entry, request);
  return request;
}

function startRemoteLeadRequest(
  leadSessionId: string,
  entry: LeadEntry,
  requestId: number,
): Promise<WorkersRefreshResult> {
  const leadDeviceId = getStickySessionDeviceId(leadSessionId);
  syncDeviceLinkWatch();
  if (isScopedPeer(leadDeviceId)) {
    const unavailable = Promise.resolve().then(() => entry.requestSeq === requestId
      ? writeWorkersSnapshot(leadSessionId, entry, requestId, 'failed', entry.snapshot.workers)
      : failedWorkersResult(leadSessionId, entry));
    entry.inFlight = unavailable;
    finishLeadRequest(leadSessionId, entry, unavailable);
    return unavailable;
  }
  const request = projectionWorkflowsFor(leadSessionId, leadDeviceId)
    .listWorkersByLead(leadSessionId)
    .then((records) => {
      if (entry.requestSeq !== requestId) {
        return {
          leadSessionId,
          requestId: entry.requestSeq,
          status: 'failed' as const,
          workers: entry.snapshot.workers,
        };
      }
      const workers = (records as unknown as Array<Record<string, unknown>>).map(mapWorkerRecord);
      return writeWorkersSnapshot(leadSessionId, entry, requestId, 'applied', workers, leadDeviceId);
    })
    .catch((err) => {
      if (entry.requestSeq === requestId) {
        log.warn('listWorkersByLead failed', err instanceof Error ? err.message : String(err));
        entry.rejectedByStandby = entry.standbyRereadRequestId !== requestId
          && extractIpcError(err)?.code === 'DEVICE_LINK_STANDBY';
        return writeWorkersSnapshot(
          leadSessionId,
          entry,
          requestId,
          'failed',
          entry.snapshot.workers,
        );
      }
      return {
        leadSessionId,
        requestId: entry.requestSeq,
        status: 'failed' as const,
        workers: entry.snapshot.workers,
      };
    });
  entry.inFlight = request;
  finishLeadRequest(leadSessionId, entry, request);
  return request;
}

function requestWorkersProjection(
  leadSessionId: string,
  options: {
    mode?: 'join' | 'active' | 'authoritative' | 'event';
    minFreshMs?: number;
  } = {},
): Promise<WorkersRefreshResult> {
  const entry = getEntry(leadSessionId);
  const mode = options.mode ?? 'join';
  const minFreshMs = options.minFreshMs ?? 0;
  if (
    mode === 'active' &&
    minFreshMs > 0 &&
    entry.snapshot.workerStatus === 'applied' &&
    nowMs() - entry.workersUpdatedAt <= minFreshMs
  ) {
    return Promise.resolve({
      leadSessionId,
      requestId: entry.snapshot.requestId,
      status: 'applied',
      workers: entry.snapshot.workers,
    });
  }

  if (mode === 'event') {
    return queueWorkersRefresh(leadSessionId, entry, coalesceMs);
  }

  if (mode === 'authoritative') {
    const settled = new Promise<WorkersRefreshResult>((resolve) => {
      entry.authoritativeWaiters.add(resolve);
    });
    if (entry.inFlight || entry.queuedRefresh) {
      void queueWorkersRefresh(leadSessionId, entry, 0);
    } else {
      startLeadRequest(leadSessionId, entry);
    }
    return settled;
  }

  if (entry.inFlight) return entry.inFlight;
  if (entry.queuedRefresh) return entry.queuedRefresh.promise;
  return startLeadRequest(leadSessionId, entry);
}

function queueWorkersRefresh(
  leadSessionId: string,
  entry: LeadEntry,
  delayMs: number,
  current?: () => boolean,
): Promise<WorkersRefreshResult> {
  const existing = entry.queuedRefresh;
  if (existing) {
    existing.current = existing.current && current;
    if (delayMs === 0 && !existing.ready) {
      if (existing.timer !== null) clearTimer(existing.timer);
      existing.timer = null;
      existing.ready = true;
      maybeStartQueuedRefresh(leadSessionId, entry);
    } else if (delayMs > 0 && !existing.ready) {
      if (existing.timer !== null) clearTimer(existing.timer);
      existing.timer = scheduleTimer(() => {
        existing.timer = null;
        existing.ready = true;
        maybeStartQueuedRefresh(leadSessionId, entry);
      }, delayMs);
    }
    return existing.promise;
  }

  let resolveQueued!: (value: WorkersRefreshResult) => void;
  const queued: QueuedRefresh = {
    current,
    promise: new Promise<WorkersRefreshResult>((resolve) => {
      resolveQueued = resolve;
    }),
    resolve: (value) => resolveQueued(value),
    timer: null,
    ready: delayMs === 0,
  };
  entry.queuedRefresh = queued;
  if (delayMs > 0) {
    queued.timer = scheduleTimer(() => {
      queued.timer = null;
      queued.ready = true;
      maybeStartQueuedRefresh(leadSessionId, entry);
    }, delayMs);
  }
  maybeStartQueuedRefresh(leadSessionId, entry);
  return queued.promise;
}

function startLeadRequest(
  leadSessionId: string,
  entry: LeadEntry,
  current?: () => boolean,
): Promise<WorkersRefreshResult> {
  const requestId = entry.requestSeq + 1;
  entry.requestSeq = requestId;
  entry.rejectedByStandby = false;
  if (isScopedPeer(getStickySessionDeviceId(leadSessionId)) || isRemoteSessionSticky(leadSessionId)) {
    return startRemoteLeadRequest(leadSessionId, entry, requestId);
  }
  return enqueueLocalBatch(leadSessionId, entry, requestId, current);
}

function rereadStandbyRejectedLeads(relayOnline: boolean, directDeviceIds: readonly string[]): void {
  for (const [leadSessionId, entry] of entries) {
    if (!entry.rejectedByStandby || entry.ownerCount <= 0) continue;
    const deviceId = getStickySessionDeviceId(leadSessionId);
    if (!relayOnline && !(deviceId && directDeviceIds.includes(deviceId))) continue;
    entry.rejectedByStandby = false;
    void requestWorkersProjection(leadSessionId);
    entry.standbyRereadRequestId = entry.requestSeq;
  }
}

function invalidateLead(leadSessionId: string, current?: () => boolean): void {
  const entry = getEntry(leadSessionId);
  if (entry.ownerCount <= 0) return;
  void queueWorkersRefresh(leadSessionId, entry, coalesceMs, current && (() => entry.ownerCount > 0 && current()));
}

export function retainWorkerProjection(leadSessionId: string | undefined): () => void {
  if (!leadSessionId) return () => undefined;
  const entry = getEntry(leadSessionId);
  entry.ownerCount += 1;
  if (entry.ownerCount === 1) {
    entry.unsubscribe = subscribeOrcaWorkerChanged(leadSessionId, current => invalidateLead(leadSessionId, current), sessionId => entry.snapshot.workers.some(worker => !worker.executionDevice && worker.sessionId === sessionId));
    void requestWorkersProjection(leadSessionId);
    if (entry.snapshot.workers.length > 0) emitGlobal();
  }
  return () => {
    entry.ownerCount = Math.max(0, entry.ownerCount - 1);
    if (entry.ownerCount !== 0) return;
    entry.unsubscribe?.();
    entry.unsubscribe = null;
    if (entry.queuedRefresh && entry.authoritativeWaiters.size === 0) {
      if (entry.queuedRefresh.timer !== null) clearTimer(entry.queuedRefresh.timer);
      entry.queuedRefresh.resolve(failedWorkersResult(leadSessionId, entry));
      entry.queuedRefresh = null;
    }
    emitGlobal();
  };
}

export function useWorkerProjectionOwner(leadSessionId: string | undefined): void {
  useEffect(() => retainWorkerProjection(leadSessionId), [leadSessionId]);
}

export function useWorkerProjectionOwners(leadSessionIds: readonly string[]): void {
  const key = stableLeadSessionIdsKey(leadSessionIds);
  const retainedRef = useRef<Map<string, () => void>>(new Map());
  const stableIds = useMemo(() => (key.length > 0 ? key.split('\0') : []), [key]);

  useEffect(() => {
    const retained = retainedRef.current;
    const next = new Set(stableIds);
    for (const [leadSessionId, release] of retained) {
      if (!next.has(leadSessionId)) {
        release();
        retained.delete(leadSessionId);
      }
    }
    for (const leadSessionId of stableIds) {
      if (!retained.has(leadSessionId)) {
        retained.set(leadSessionId, retainWorkerProjection(leadSessionId));
      }
    }
  }, [stableIds]);

  useEffect(() => {
    return () => {
      const retained = retainedRef.current;
      for (const release of retained.values()) release();
      retained.clear();
    };
  }, []);
}

export function getWorkerProjectionSnapshot(
  leadSessionId: string | undefined,
): WorkersSnapshot {
  if (!leadSessionId) return DEFAULT_SNAPSHOT;
  return entries.get(leadSessionId)?.snapshot ?? DEFAULT_SNAPSHOT;
}

export function subscribeWorkerProjection(
  leadSessionId: string | undefined,
  listener: () => void,
): () => void {
  if (!leadSessionId) return () => undefined;
  const entry = getEntry(leadSessionId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

export function subscribeWorkerProjections(
  leadSessionIds: readonly string[],
  listener: () => void,
): () => void {
  const ids = stableLeadSessionIds(leadSessionIds);
  if (ids.length === 0) return () => undefined;
  const unsubscribes = ids.map((leadSessionId) =>
    subscribeWorkerProjection(leadSessionId, listener),
  );
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

export function useWorkerProjection(leadSessionId: string | undefined): WorkersSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkerProjection(leadSessionId, listener),
    [leadSessionId],
  );
  const getSnapshot = useCallback(
    () => getWorkerProjectionSnapshot(leadSessionId),
    [leadSessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function subscribeAllWorkerProjections(listener: () => void): () => void {
  globalListeners.add(listener);
  return () => {
    globalListeners.delete(listener);
  };
}

export function getAllWorkerProjectionVersion(): number {
  return globalVersion;
}

export function listRetainedWorkerProjections(): Array<readonly [string, WorkersSnapshot]> {
  const result: Array<readonly [string, WorkersSnapshot]> = [];
  for (const [leadSessionId, entry] of entries) {
    if (entry.ownerCount > 0) result.push([leadSessionId, entry.snapshot]);
  }
  return result;
}

export function useWorkerProjectionVersion(): number {
  return useSyncExternalStore(
    subscribeAllWorkerProjections,
    getAllWorkerProjectionVersion,
    getAllWorkerProjectionVersion,
  );
}

export function revalidateWorkersProjection(
  leadSessionId: string,
): Promise<WorkersRefreshResult> {
  return requestWorkersProjection(leadSessionId, { mode: 'authoritative' });
}

export function revalidateActiveWorkersProjection(leadSessionId: string): Promise<WorkersRefreshResult> {
  return requestWorkersProjection(leadSessionId, {
    mode: 'active',
    minFreshMs: ACTIVE_REVALIDATE_FRESH_MS,
  });
}

function requestWorkerSettings(
  leadSessionId: string,
  options: { minFreshMs?: number; respectDenialCooldown?: boolean } = {},
): Promise<WorkerSettingsRefreshResult> {
  const minFreshMs = options.minFreshMs ?? 0;
  const respectDenialCooldown = options.respectDenialCooldown === true;
  const entry = getEntry(leadSessionId);
  const leadDeviceId = getStickySessionDeviceId(leadSessionId);
  if (entry.settingsDeviceId !== leadDeviceId) {
    entry.settingsDeviceId = leadDeviceId;
    entry.settingsInFlight = null;
    entry.settingsInFlightPassive = false;
    entry.settingsUpdatedAt = 0;
    entry.settingsAppliedSeq = 0;
    if (
      entry.snapshot.hardLimit !== DEFAULT_SNAPSHOT.hardLimit ||
      entry.snapshot.softLimit !== DEFAULT_SNAPSHOT.softLimit
    ) {
      entry.snapshot = {
        ...entry.snapshot,
        hardLimit: DEFAULT_SNAPSHOT.hardLimit,
        softLimit: DEFAULT_SNAPSHOT.softLimit,
      };
      emitEntry(entry);
    }
  }
  if (isScopedPeer(leadDeviceId)) {
    return Promise.resolve({ status: 'failed', hardLimit: null });
  }
  if (leadDeviceId) {
    syncDeviceLinkWatch();
    if (respectDenialCooldown && isSettingsPeerCoolingDown(leadDeviceId)) {
      return Promise.resolve({ status: 'failed', hardLimit: null });
    }
  }
  if (minFreshMs > 0 && nowMs() - entry.settingsUpdatedAt <= minFreshMs) {
    return Promise.resolve({ status: 'applied', hardLimit: entry.snapshot.hardLimit });
  }
  if (entry.settingsInFlight && (respectDenialCooldown || !entry.settingsInFlightPassive)) {
    return entry.settingsInFlight;
  }

  const requestId = entry.settingsSeq + 1;
  entry.settingsSeq = requestId;
  const epoch = entry.settingsEpoch;
  const workflows = projectionWorkflowsFor(leadSessionId, leadDeviceId);
  const request = readCollaborationSettingsForDevice(
    leadDeviceId,
    () => workflows.getCollaborationSettings(),
    { respectDenialCooldown },
  ).then((settings) => {
      if (
        entry.settingsEpoch !== epoch ||
        entry.settingsAppliedSeq > requestId ||
        getStickySessionDeviceId(leadSessionId) !== leadDeviceId
      ) {
        return { status: 'failed' as const, hardLimit: null };
      }
      const raw = settings as Record<string, unknown> | null;
      const rawHardLimit = raw?.workerHardLimit;
      const rawSoftLimit = raw?.workerSoftLimit;
      const hardLimit =
        typeof rawHardLimit === 'number' && Number.isFinite(rawHardLimit) && rawHardLimit >= 0
          ? rawHardLimit
          : null;
      const softLimit =
        typeof rawSoftLimit === 'number' && Number.isFinite(rawSoftLimit) && rawSoftLimit >= 0
          ? rawSoftLimit
          : null;
      if (hardLimit === null) return { status: 'failed' as const, hardLimit: null };
      const nextSoftLimit = softLimit !== null ? softLimit : entry.snapshot.softLimit;
      entry.settingsAppliedSeq = requestId;
      entry.settingsUpdatedAt = nowMs();
      if (
        entry.snapshot.hardLimit !== hardLimit ||
        entry.snapshot.softLimit !== nextSoftLimit
      ) {
        entry.snapshot = {
          ...entry.snapshot,
          hardLimit,
          softLimit: nextSoftLimit,
        };
        emitEntry(entry);
      }
      return { status: 'applied' as const, hardLimit, ...(softLimit !== null ? { softLimit } : {}) };
    });
  entry.settingsInFlight = request;
  entry.settingsInFlightPassive = respectDenialCooldown;
  void request.finally(() => {
    if (entry.settingsInFlight === request) {
      entry.settingsInFlight = null;
      entry.settingsInFlightPassive = false;
    }
  });
  return request;
}

export function revalidateActiveWorkerSettings(
  leadSessionId: string,
): Promise<WorkerSettingsRefreshResult> {
  return requestWorkerSettings(leadSessionId, {
    minFreshMs: ACTIVE_REVALIDATE_FRESH_MS,
    respectDenialCooldown: true,
  });
}

export async function refreshWorkerCreationState(
  leadSessionId: string,
): Promise<WorkerCreationRefreshResult> {
  const [workersResult, settingsResult] = await Promise.all([
    requestWorkersProjection(leadSessionId, { mode: 'authoritative' }),
    requestWorkerSettings(leadSessionId, { respectDenialCooldown: false }),
  ]);
  if (workersResult.status !== 'applied' || settingsResult.status !== 'applied') {
    return {
      status: 'failed',
      workers: workersResult.workers,
      hardLimit: settingsResult.hardLimit,
    };
  }
  return {
    status: 'applied',
    workers: workersResult.workers,
    hardLimit: settingsResult.hardLimit,
    ...(settingsResult.softLimit !== undefined ? { softLimit: settingsResult.softLimit } : {}),
  };
}

export function getActiveWorkerCount(workers: readonly WorkerInfo[]): number {
  return workers.filter((w) => isActiveWorkerStatus(w.status)).length;
}

export function clearWorkerProjectionStore(leadSessionId?: string): void {
  const clearEntry = (id: string, entry: LeadEntry) => {
    entry.requestSeq += 1;
    entry.rejectedByStandby = false;
    entry.settingsEpoch += 1;
    entry.settingsAppliedSeq = 0;
    entry.inFlight = null;
    entry.settingsInFlight = null;
    entry.settingsInFlightPassive = false;
    const failed = failedWorkersResult(id, entry);
    const queuedBatchItem = localBatchQueue.get(id);
    if (queuedBatchItem?.entry === entry) {
      localBatchQueue.delete(id);
      queuedBatchItem.resolve(failed);
    }
    if (entry.queuedRefresh) {
      if (entry.queuedRefresh.timer !== null) clearTimer(entry.queuedRefresh.timer);
      entry.queuedRefresh.resolve(failed);
      entry.queuedRefresh = null;
    }
    for (const resolve of entry.authoritativeWaiters) resolve(failed);
    entry.authoritativeWaiters.clear();
    entry.unsubscribe?.();
    entry.unsubscribe = null;
    entry.snapshot = { ...DEFAULT_SNAPSHOT };
    entry.workersUpdatedAt = 0;
    entry.settingsUpdatedAt = 0;
    emitEntry(entry);

    if (entry.ownerCount > 0) {
      entry.unsubscribe = subscribeOrcaWorkerChanged(id, current => invalidateLead(id, current), sessionId => entry.snapshot.workers.some(worker => !worker.executionDevice && worker.sessionId === sessionId));
      void requestWorkersProjection(id);
    } else if (entry.listeners.size === 0) {
      entries.delete(id);
    }
  };
  if (leadSessionId) {
    const entry = entries.get(leadSessionId);
    if (entry) clearEntry(leadSessionId, entry);
  } else {
    resetSettingsPeerWatch();
    for (const [id, entry] of entries) clearEntry(id, entry);
  }
  if (localBatchQueue.size === 0 && localBatchTimer !== null) {
    clearTimer(localBatchTimer);
    localBatchTimer = null;
  }
  emitGlobal();
}

export function __setWorkerProjectionCoalesceMsForTest(value: number): void {
  coalesceMs = value;
}

export function __getWorkerProjectionOwnerCountForTest(leadSessionId: string): number {
  return entries.get(leadSessionId)?.ownerCount ?? 0;
}
