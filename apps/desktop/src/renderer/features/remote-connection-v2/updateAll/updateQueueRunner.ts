import type { PeerAppUpdateIdleInstall, PeerAppUpdateIdleWait, PeerAppUpdateStatus } from '@cindy/device-link';
import { compareCindyVersions } from '@cindy/plugin-protocol';
import {
  isCloudHostUpdateInProgress,
  type CloudHostUpdateReason,
  type CloudHostUpdateRequest,
  type CloudHostUpdateStatusResult,
} from '../../../../shared/cloudComputer';
import { isAtLeastVersion } from '../../device-link/cloudHostUpdate';
import {
  UPDATE_NOW_VALID_MS,
  declineQueueItem,
  dropQueueItem,
  expireQueue,
  failQueueItem,
  finishQueueItem,
  isAwayWithRequest,
  isLostItem,
  isMovingItem,
  isOpenItem,
  isProvenItem,
  isQueueHalted,
  isTrialRunning,
  patchQueueItem,
  settleQueueCancel,
  skipQueueItems,
  wantsUpdateNow,
  type UpdateQueueFailure,
  type UpdateQueueItem,
  type UpdateQueueState,
} from './updateQueueState';

export interface UpdateQueueDevice {
  id: string;
  online: boolean;
  version: string | null;
  controllable: boolean;
  busy: boolean;
}

export type UpdateQueueStatusAnswer = { ok: true; status: PeerAppUpdateStatus } | { ok: false; code: string };
export type UpdateQueueInstallAnswer =
  | { ok: true; phase: 'downloading' | 'relaunching'; targetVersion: string }
  | { ok: false; code: string };
export type UpdateQueueCloudAnswer =
  | { ok: true; operationId: string }
  | { ok: false; code: 'changed' | 'unknown' | 'failed' };

export interface UpdateQueuePorts {
  read(): UpdateQueueState | null;
  change(update: (state: UpdateQueueState) => UpdateQueueState | null): void;
  devices(): readonly UpdateQueueDevice[] | null;
  isRegistered(id: string): boolean | null;
  selfVersion(): string | null;
  status(id: string): Promise<UpdateQueueStatusAnswer>;
  install(id: string, version: string, currentVersion: string): Promise<UpdateQueueInstallAnswer>;
  installWhenIdle(id: string, version: string): Promise<UpdateQueueStatusAnswer>;
  cancelIdleInstall(id: string): Promise<UpdateQueueStatusAnswer>;
  idleSeconds(id: string): Promise<number | null>;
  isViewed(id: string): Promise<boolean | null>;
  cloudStatus(computerId: string): Promise<CloudHostUpdateStatusResult | null>;
  cloudInstall(request: CloudHostUpdateRequest): Promise<UpdateQueueCloudAnswer>;
  newOperationId(): string;
  updated(id: string, version: string | null): void;
  watched(): boolean;
  now(): number;
  later(run: () => void, ms: number): () => void;
}

export const DOWNLOAD_POLL_MS = 3_000;
export const RELAUNCH_POLL_MS = 4_000;
export const CLOUD_POLL_MS = 5_000;
export const WATCHED_WAIT_POLL_MS = 20_000;
export const WAIT_POLL_MS = 60_000;
export const TARGET_WAIT_POLL_MS = 5 * 60_000;
export const CLOUD_BUSY_RETRY_MS = 2 * 60_000;
export const CLOUD_ACCEPTED_WAIT_MS = 60_000;
export const RETURN_TIMEOUT_MS = 5 * 60_000;
export const RECONNECT_TIMEOUT_MS = 60_000;
export const REQUESTED_RETURN_MS = 2 * 60_000;
export const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
export const TRIAL_ORDER_GRACE_MS = 8_000;
export const IDLE_SECONDS = 600;
export const IDLE_SECONDS_BEFORE_DOWNLOAD = 1_800;
const SUSPENDED_GAP_MS = 10 * 60_000;
const MAX_SYNC_GAP_MS = 5 * 60_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const SOON_MS = 1_000;
const MAX_PARALLEL = 4;
const MISSES_UNTIL_UNREACHABLE = 3;
const MISSES_UNTIL_RESTARTING = 2;
const MAX_REPEATS = 3;

const DOWNLOAD_ERRORS: ReadonlySet<string> = new Set(['download_failed', 'manifest_failed', 'not_ready']);
const NOT_RESTARTED_ERRORS: ReadonlySet<string> = new Set(['relaunch_cancelled']);
const STALE_TARGET_ERRORS: ReadonlySet<string> = new Set(['version_changed', 'idle']);
const MANUAL_ERRORS: ReadonlySet<string> = new Set(['unsupported', 'manual_download']);
const NOT_STARTED_STATES: ReadonlySet<string> = new Set(['available', 'ready', 'downloading', 'failed']);
const MANUAL_CLOUD_REASONS: ReadonlySet<CloudHostUpdateReason> = new Set([
  'disabled', 'not_host', 'unsupported_provider', 'host_outdated',
]);

const TIMEOUTS: Partial<Record<UpdateQueueItem['step'], { ms: number; reason: UpdateQueueFailure }>> = {
  downloading: { ms: DOWNLOAD_TIMEOUT_MS, reason: 'download' },
  updating: { ms: DOWNLOAD_TIMEOUT_MS, reason: 'unchanged' },
  relaunching: { ms: RETURN_TIMEOUT_MS, reason: 'lost' },
  reconnecting: { ms: RECONNECT_TIMEOUT_MS, reason: 'lost' },
};

function deadlineOf(item: UpdateQueueItem): number {
  if (isOpenItem(item) && item.now !== undefined) return item.now + UPDATE_NOW_VALID_MS;
  if (isAwayWithRequest(item)) return item.since + REQUESTED_RETURN_MS;
  return item.since + (TIMEOUTS[item.step]?.ms ?? Number.POSITIVE_INFINITY);
}

export function hasReachedVersion(version: string | null | undefined, target: string): boolean {
  return Boolean(version) && (compareCindyVersions(version!, target) ?? -1) >= 0;
}

function failureFor(errorCode: string | undefined, wasDownloading: boolean): UpdateQueueFailure | null {
  if (!errorCode) return wasDownloading ? 'download' : 'same';
  if (STALE_TARGET_ERRORS.has(errorCode)) return null;
  if (MANUAL_ERRORS.has(errorCode)) return 'manual';
  if (DOWNLOAD_ERRORS.has(errorCode)) return 'download';
  return NOT_RESTARTED_ERRORS.has(errorCode) ? 'unchanged' : 'same';
}

interface Wait {
  to?: string;
  waitingFor?: PeerAppUpdateIdleWait;
  tasks?: number;
  onTarget?: boolean;
}

function createSlots(size: number) {
  let used = 0;
  const waiting: (() => void)[] = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (used >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    used += 1;
    try {
      return await run();
    } finally {
      used -= 1;
      waiting.shift()?.();
    }
  };
}

export function createUpdateQueueRunner(ports: UpdateQueuePorts) {
  const inSlot = createSlots(MAX_PARALLEL);
  const timers = new Map<string, () => void>();
  const visiting = new Set<string>();
  const cancelling = new Set<string>();
  const cancelRetryAt = new Map<string, number>();
  const seen = new Set<string>();
  const parked = new Set<string>();
  const misses = new Map<string, number>();
  const unconfirmed = new Set<string>();
  const restarted = new Set<string>();
  const repeats = new Map<string, number>();
  const signatures = new Map<string, string>();
  let stopDeadline: (() => void) | null = null;
  let lastSettledAt: number | null = null;
  let lastGate = { isOpen: false, proven: 0 };
  let runStartedAt: number | null = null;
  let syncing = false;
  let disposed = false;

  const change: UpdateQueuePorts['change'] = (update) => {
    if (!disposed) ports.change(update);
  };
  const itemOf = (id: string) =>
    disposed ? null : ports.read()?.items.find((item) => item.id === id) ?? null;
  const deviceOf = (id: string) => ports.devices()?.find((device) => device.id === id) ?? null;
  const patch = (id: string, changes: Partial<Omit<UpdateQueueItem, 'id'>>) =>
    change((state) => patchQueueItem(state, id, changes));
  const isUrgent = (item: UpdateQueueItem) => wantsUpdateNow(item, ports.now());
  const forget = (id: string) => {
    timers.get(id)?.();
    timers.delete(id);
    seen.delete(id);
    parked.delete(id);
    misses.delete(id);
    unconfirmed.delete(id);
    restarted.delete(id);
    repeats.delete(id);
    signatures.delete(id);
  };

  const missed = (id: string): number => {
    const count = (misses.get(id) ?? 0) + 1;
    misses.set(id, count);
    return count;
  };
  const backoff = (count: number) => Math.min(RETRY_MIN_MS * 2 ** Math.max(0, count - 1), RETRY_MAX_MS);

  const waitPoll = ({ onTarget }: Wait): number => {
    if (ports.watched()) return WATCHED_WAIT_POLL_MS;
    return onTarget ? TARGET_WAIT_POLL_MS : WAIT_POLL_MS;
  };

  function wantsVisit(state: UpdateQueueState, item: UpdateQueueItem, device: UpdateQueueDevice): boolean {
    if (item.cloudId && item.step === 'updating') return true;
    if (!device.online || (!device.controllable && !item.cloudId)) return false;
    if (isMovingItem(item) || isLostItem(item)) return true;
    return isOpenItem(item) && (state.on || isUrgent(item));
  }

  const isGateOpen = (state: UpdateQueueState): boolean =>
    state.on && !isQueueHalted(state) && !isTrialRunning(state);

  function mayBegin(id: string, to: string): boolean {
    const state = ports.read();
    const item = itemOf(id);
    if (!state || !item || !isOpenItem(item)) return false;
    if (isUrgent(item)) return true;
    if (state.on && isProvenItem(state, { ...item, to })) return true;
    return isGateOpen(state) && !isWaitingForEarlier(state, id);
  }

  function isWaitingForEarlier(state: UpdateQueueState, id: string): boolean {
    if (ports.now() - state.startedAt >= TRIAL_ORDER_GRACE_MS) return false;
    const index = state.items.findIndex((item) => item.id === id);
    return state.items.slice(0, index).some((item) => {
      const device = deviceOf(item.id);
      return isOpenItem(item) && !seen.has(item.id) && device !== null && wantsVisit(state, item, device);
    });
  }

  function fail(id: string, reason: UpdateQueueFailure): null {
    repeats.delete(id);
    change((state) => failQueueItem(state, id, reason, ports.now()));
    return null;
  }

  function finish(id: string, version: string | null): null {
    change((state) => finishQueueItem(state, id, version, ports.now()));
    ports.updated(id, version);
    return null;
  }

  function requeue(id: string): void {
    patch(id, {
      step: 'queued',
      since: ports.now(),
      waitingFor: undefined,
      tasks: undefined,
      onTarget: undefined,
      operationId: undefined,
    });
  }

  function follow(item: UpdateQueueItem, step: 'downloading' | 'relaunching' | 'updating', to?: string | null): void {
    unconfirmed.delete(item.id);
    patch(item.id, {
      step,
      ...(item.step === step ? {} : { since: ports.now() }),
      ...(to ? { to } : {}),
      waitingFor: undefined,
      tasks: undefined,
      onTarget: undefined,
      reason: undefined,
      unreachable: undefined,
    });
  }

  function followInstall(item: UpdateQueueItem, status: PeerAppUpdateStatus): number {
    const isRelaunching = status.state === 'relaunching';
    follow(item, isRelaunching ? 'relaunching' : 'downloading', status.targetVersion);
    return isRelaunching ? RELAUNCH_POLL_MS : DOWNLOAD_POLL_MS;
  }

  function tryAgain(item: UpdateQueueItem, reason: UpdateQueueFailure): number | null {
    const count = (repeats.get(item.id) ?? 0) + 1;
    if (count > MAX_REPEATS) return fail(item.id, reason);
    repeats.set(item.id, count);
    requeue(item.id);
    return backoff(count);
  }

  function rest(item: UpdateQueueItem, wait: Wait): void {
    unconfirmed.delete(item.id);
    const step = wait.waitingFor ? 'waiting' : 'queued';
    patch(item.id, {
      step,
      ...(item.step === step ? {} : { since: ports.now() }),
      ...(wait.to ? { to: wait.to } : {}),
      waitingFor: wait.waitingFor,
      tasks: wait.tasks && wait.tasks > 0 ? wait.tasks : undefined,
      onTarget: wait.onTarget ? true : undefined,
      reason: undefined,
      unreachable: undefined,
      operationId: undefined,
    });
  }

  function hold(item: UpdateQueueItem, wait: Wait): number {
    repeats.delete(item.id);
    rest(item, wait);
    return waitPoll(wait);
  }

  async function holdOnTarget(
    item: UpdateQueueItem,
    status: PeerAppUpdateStatus,
    request: PeerAppUpdateIdleInstall,
  ): Promise<number | null> {
    const state = ports.read();
    if (!state) return null;
    const isOurs = item.asked === true || item.id in state.cancels;
    const wait = {
      to: status.targetVersion ?? request.targetVersion,
      waitingFor: request.waitingFor,
      tasks: status.activeTaskCount,
    };
    if (!state.on) {
      change((current) => dropQueueItem(
        isOurs ? { ...current, cancels: { ...current.cancels, [item.id]: ports.now() } } : current,
        item.id,
      ));
      return null;
    }
    if (isOurs) patch(item.id, { asked: true, onTarget: true });
    if (isOurs && !isProvenItem(state, { ...item, to: wait.to })) return takeBack(item.id, wait);
    return hold(item, { ...wait, onTarget: true });
  }

  async function takeBack(id: string, wait: Wait): Promise<number | null> {
    const answer = await ports.cancelIdleInstall(id);
    const item = itemOf(id);
    if (!item) return null;
    if (!answer.ok) {
      hold(item, { ...wait, onTarget: true });
      return backoff(missed(id));
    }
    change((state) => settleQueueCancel(state, id));
    patch(id, { asked: undefined });
    if (isInstalling(item, answer.status)) return followInstall(item, answer.status);
    return hold(item, { ...wait, onTarget: answer.status.idleInstall !== undefined });
  }

  function uncheckable(item: UpdateQueueItem): number | null {
    const count = missed(item.id);
    if (isOpenItem(item) && count >= MISSES_UNTIL_UNREACHABLE) {
      misses.delete(item.id);
      return fail(item.id, 'check');
    }
    return backoff(count);
  }

  function noAnswer(item: UpdateQueueItem, code: string): number | null {
    const count = missed(item.id);
    if (isLostItem(item)) return WAIT_POLL_MS;
    if (isMovingItem(item)) {
      if (item.step === 'downloading' && count >= MISSES_UNTIL_RESTARTING) follow(item, 'relaunching');
      return RELAUNCH_POLL_MS;
    }
    if (code === 'CHANNEL_NOT_ALLOWED') return fail(item.id, 'manual');
    if (count >= MISSES_UNTIL_UNREACHABLE) patch(item.id, { unreachable: true });
    return backoff(count);
  }

  function refused(item: UpdateQueueItem, code: string): number | null {
    switch (code) {
      case 'PEER_APP_UPDATE_BUSY':
        follow(item, 'downloading');
        return DOWNLOAD_POLL_MS;
      case 'PEER_APP_UPDATE_UNSUPPORTED':
        return fail(item.id, 'manual');
      case 'PEER_APP_UPDATE_VERSION_CHANGED':
      case 'PEER_APP_UPDATE_NO_UPDATE':
      case 'PEER_APP_UPDATE_UNAVAILABLE':
      case 'CHANNEL_NOT_ALLOWED':
        return tryAgain(item, 'check');
      default:
        unconfirmed.add(item.id);
        return DOWNLOAD_POLL_MS;
    }
  }

  async function legacyIdleWait(id: string, status: PeerAppUpdateStatus): Promise<PeerAppUpdateIdleWait | null> {
    if (status.busy !== false) return 'tasks';
    const [isViewed, idleSeconds] = await Promise.all([ports.isViewed(id), ports.idleSeconds(id)]);
    if (isViewed) return 'remote';
    if (isViewed === null || idleSeconds === null) return 'unknown';
    const needed = status.state === 'ready' ? IDLE_SECONDS : IDLE_SECONDS_BEFORE_DOWNLOAD;
    return idleSeconds >= needed ? null : 'person';
  }

  function start(id: string, status: PeerAppUpdateStatus, to: string): void {
    patch(id, {
      step: 'downloading',
      since: ports.now(),
      from: status.currentVersion,
      to,
      waitingFor: undefined,
      tasks: undefined,
      onTarget: undefined,
      reason: undefined,
      unreachable: undefined,
    });
  }

  async function installNow(id: string, status: PeerAppUpdateStatus, to: string): Promise<number | null> {
    start(id, status, to);
    const answer = await ports.install(id, to, status.currentVersion);
    const item = itemOf(id);
    if (!item) return null;
    if (!answer.ok) return refused(item, answer.code);
    follow(item, answer.phase, answer.targetVersion);
    return answer.phase === 'relaunching' ? RELAUNCH_POLL_MS : DOWNLOAD_POLL_MS;
  }

  async function askToInstallWhenIdle(
    waiting: UpdateQueueItem,
    status: PeerAppUpdateStatus,
    to: string,
    waitingFor: PeerAppUpdateIdleWait | null,
  ): Promise<number | null> {
    const { id } = waiting;
    if (waitingFor) rest(waiting, { to, waitingFor, tasks: status.activeTaskCount });
    else start(id, status, to);
    patch(id, { from: status.currentVersion, asked: true });
    const answer = await ports.installWhenIdle(id, to);
    const item = itemOf(id);
    if (!item) return null;
    if (!answer.ok) return refused(item, answer.code);
    const accepted = answer.status;
    if (accepted.idleInstall) return holdOnTarget(item, accepted, accepted.idleInstall);
    if (!accepted.installing && NOT_STARTED_STATES.has(accepted.state)) return tryAgain(item, 'check');
    return readStatus(item, accepted);
  }

  async function readMovedStatus(
    item: UpdateQueueItem,
    status: PeerAppUpdateStatus,
    to: string,
  ): Promise<number | null> {
    if (status.idleInstall && !isUrgent(item)) return holdOnTarget(item, status, status.idleInstall);
    const wasUnconfirmed = unconfirmed.delete(item.id);
    const wasDownloading = item.step === 'downloading' && !restarted.has(item.id);
    const hasChanged = item.from !== null && status.currentVersion !== item.from;
    const hasStopped = wasUnconfirmed || (wasDownloading && status.state !== 'available');
    const reason = hasChanged || (hasStopped && !status.lastErrorCode)
      ? null
      : failureFor(status.lastErrorCode, wasDownloading);
    if (reason) return fail(item.id, reason);
    if (ports.read()?.on || isUrgent(item)) {
      patch(item.id, { from: status.currentVersion, to, reason: undefined });
      return tryAgain(item, wasDownloading ? 'download' : 'unchanged');
    }
    if (!hasChanged) return fail(item.id, wasDownloading ? 'download' : 'unchanged');
    change((state) => dropQueueItem(state, item.id));
    return null;
  }

  function isReadyToJoin(item: UpdateQueueItem, to: string): boolean {
    const state = ports.read();
    return state?.on === true && !item.asked && isProvenItem(state, { ...item, to });
  }

  async function readOpenStatus(
    item: UpdateQueueItem,
    status: PeerAppUpdateStatus,
    to: string,
  ): Promise<number | null> {
    if (isUrgent(item)) return installNow(item.id, status, to);
    if (status.unattendedInstallSupported === false) return fail(item.id, 'manual');
    const waitsItself = status.idleInstallSupported === true;
    if (status.idleInstall && !isReadyToJoin(item, to)) return holdOnTarget(item, status, status.idleInstall);
    if (status.state === 'downloading' && !waitsItself) return hold(item, { to });
    const waitingFor = waitsItself
      ? (status.idleBlockedBy === undefined ? 'unknown' : status.idleBlockedBy)
      : await legacyIdleWait(item.id, status);
    const state = ports.read();
    const latest = itemOf(item.id);
    if (!state || !latest || !isOpenItem(latest)) return null;
    const isProven = isProvenItem(state, { ...latest, to });
    if (mayBegin(item.id, to) && (waitingFor === null || (waitsItself && isProven))) {
      return waitsItself
        ? askToInstallWhenIdle(latest, status, to, waitingFor)
        : installNow(item.id, status, to);
    }
    const next = hold(latest, { to, waitingFor: waitingFor ?? undefined, tasks: status.activeTaskCount });
    if (waitingFor || isProven || !isWaitingForEarlier(state, item.id)) return next;
    parked.add(item.id);
    return state.startedAt + TRIAL_ORDER_GRACE_MS - ports.now();
  }

  function isInstalling(item: UpdateQueueItem, status: PeerAppUpdateStatus): boolean {
    if (status.installing || status.state === 'relaunching') return true;
    return status.state === 'downloading' && status.idleInstallSupported === undefined && isMovingItem(item);
  }

  const mayWaitForIdle = (item: UpdateQueueItem, status: PeerAppUpdateStatus): boolean =>
    status.state === 'downloading' && isOpenItem(item) && isUrgent(item);

  async function readStatus(item: UpdateQueueItem, status: PeerAppUpdateStatus): Promise<number | null> {
    if (status.idleInstallDeclined && item.asked && !isUrgent(item)) {
      change((state) => declineQueueItem(state, item.id));
      return null;
    }
    if (isInstalling(item, status) && !mayWaitForIdle(item, status)) return followInstall(item, status);
    if (status.state === 'up-to-date') return finish(item.id, status.currentVersion);
    if (status.state === 'unsupported') return fail(item.id, 'manual');
    if (status.state === 'failed' && status.idleInstall && !isUrgent(item)) {
      return holdOnTarget(item, status, status.idleInstall);
    }
    if (status.state === 'failed' || !status.targetVersion) return uncheckable(item);
    return isMovingItem(item) || isLostItem(item)
      ? readMovedStatus(item, status, status.targetVersion)
      : readOpenStatus(item, status, status.targetVersion);
  }

  async function visitPeer(id: string): Promise<number | null> {
    const answer = await ports.status(id);
    const item = itemOf(id);
    if (!item || item.step === 'done') return null;
    if (!answer.ok) return noAnswer(item, answer.code);
    if (answer.status.state !== 'failed') misses.delete(id);
    return readStatus(item, answer.status);
  }

  function readFinishedCloudUpdate(item: UpdateQueueItem, result: CloudHostUpdateStatusResult): number | null {
    const operation = result.operation;
    if (!operation || (item.operationId && operation.id !== item.operationId)) {
      if (ports.now() - item.since < CLOUD_ACCEPTED_WAIT_MS) return CLOUD_POLL_MS;
      return tryAgain(item, 'unchanged');
    }
    switch (operation.status) {
      case 'updated':
      case 'already_current':
        return finish(item.id, operation.toVersion ?? result.latest?.version ?? item.to);
      case 'busy':
        hold(item, { waitingFor: 'tasks' });
        return CLOUD_BUSY_RETRY_MS;
      case 'rolled_back':
        return fail(item.id, 'rollback');
      default:
        return fail(item.id, 'unchanged');
    }
  }

  async function visitCloud(id: string, computerId: string): Promise<number | null> {
    const result = await ports.cloudStatus(computerId);
    const item = itemOf(id);
    if (!item || item.step === 'done') return null;
    if (!result) return backoff(missed(id));
    misses.delete(id);
    if (isCloudHostUpdateInProgress(result.operation?.status)) {
      follow(item, 'updating', result.operation?.toVersion ?? result.latest?.version);
      return CLOUD_POLL_MS;
    }
    if (item.step === 'updating') return readFinishedCloudUpdate(item, result);
    if (!result.supported || (result.reason && MANUAL_CLOUD_REASONS.has(result.reason))) return fail(id, 'manual');
    if (!result.latest) return result.reason === 'release_unavailable' ? uncheckable(item) : TARGET_WAIT_POLL_MS;
    const device = deviceOf(id);
    const to = result.latest.version;
    if (isAtLeastVersion(device?.version, to)) return finish(id, device?.version ?? to);
    if (!result.available) return hold(item, { to });
    if (device?.busy && !isUrgent(item)) return hold(item, { to, waitingFor: 'tasks' });
    if (!mayBegin(id, to)) return hold(item, { to });
    const operationId = ports.newOperationId();
    patch(id, { step: 'updating', since: ports.now(), to, operationId, waitingFor: undefined, reason: undefined });
    const force = item.force === true && isUrgent(item);
    const answer = await ports.cloudInstall({ computerId, operationId, force });
    if (answer.ok) {
      patch(id, { operationId: answer.operationId });
      return CLOUD_POLL_MS;
    }
    if (answer.code === 'unknown') return CLOUD_POLL_MS;
    if (answer.code === 'failed') return fail(id, 'unchanged');
    const latest = itemOf(id);
    return latest && tryAgain(latest, 'check');
  }

  async function visit(id: string): Promise<void> {
    if (disposed || visiting.has(id) || cancelling.has(id)) return;
    const state = ports.read();
    const item = itemOf(id);
    const device = deviceOf(id);
    if (!state || !item || !device || !wantsVisit(state, item, device)) return;
    const askedAt = item.now;
    visiting.add(id);
    let next: number | null = null;
    try {
      next = await inSlot(() => (item.cloudId ? visitCloud(id, item.cloudId) : visitPeer(id)));
    } catch {
      next = backoff(missed(id));
    } finally {
      visiting.delete(id);
      seen.add(id);
    }
    if (disposed) return;
    const latest = itemOf(id);
    if (latest) signatures.set(id, signatureOf(latest));
    const isNewlyUrgent = latest !== null && isOpenItem(latest) && isUrgent(latest) && latest.now !== askedAt;
    if (isNewlyUrgent) schedule(id, 0);
    else if (next !== null) schedule(id, next);
    releaseParked();
    sync(id);
  }

  function releaseParked(): void {
    const state = ports.read();
    if (!state) return;
    for (const id of parked) {
      if (isWaitingForEarlier(state, id)) continue;
      parked.delete(id);
      schedule(id, 0);
    }
  }

  function schedule(id: string, ms: number): void {
    if (disposed) return;
    timers.get(id)?.();
    timers.set(id, ports.later(() => {
      timers.delete(id);
      void visit(id);
    }, ms));
  }

  function signatureOf(item: UpdateQueueItem): string {
    const device = deviceOf(item.id);
    return JSON.stringify([
      item.step, item.since, item.now, item.force, device?.online, device?.controllable, device?.version,
    ]);
  }

  async function runCancel(id: string): Promise<void> {
    cancelling.add(id);
    try {
      const { ok } = await inSlot(() => ports.cancelIdleInstall(id));
      if (ok) change((state) => settleQueueCancel(state, id));
      else cancelRetryAt.set(id, ports.now() + backoff(missed(`cancel:${id}`)));
    } catch {
      cancelRetryAt.set(id, ports.now() + backoff(missed(`cancel:${id}`)));
    } finally {
      cancelling.delete(id);
    }
    sync();
  }

  function hasArrived(item: UpdateQueueItem, version: string | null): boolean {
    if (!item.to) return false;
    return item.cloudId ? isAtLeastVersion(version, item.to) : hasReachedVersion(version, item.to);
  }

  function settleItem(
    state: UpdateQueueState,
    item: UpdateQueueItem,
    device: UpdateQueueDevice | undefined,
    now: number,
    wasSuspended: boolean,
  ): UpdateQueueState | null {
    if (!device) return ports.isRegistered(item.id) === false ? dropQueueItem(state, item.id) : state;
    if (item.step === 'done') return state;
    if (item.to && device.online && hasArrived(item, device.version)) {
      return finishQueueItem(state, item.id, device.version, now);
    }
    if (item.now !== undefined && !wantsUpdateNow(item, now)) {
      if (!state.on && isOpenItem(item) && device.online) return failQueueItem(state, item.id, 'check', now);
      const calm = patchQueueItem(state, item.id, { now: undefined, force: undefined });
      return settleItem(calm, calm.items.find(({ id }) => id === item.id)!, device, now, wasSuspended);
    }
    if (!state.on && isOpenItem(item) && item.now === undefined) return skipQueueItems(state, [item.id], now);
    if (isAwayWithRequest(item) && device.online) return patchQueueItem(state, item.id, { step: 'queued', since: now });
    if (wasSuspended && isMovingItem(item)) return patchQueueItem(state, item.id, { since: now });
    if (!device.online && !item.cloudId) {
      if (item.step === 'downloading') return patchQueueItem(state, item.id, { step: 'relaunching', since: now });
      if (item.step === 'waiting') {
        return patchQueueItem(state, item.id, {
          step: item.onTarget ? 'reconnecting' : 'queued',
          since: now,
          waitingFor: undefined,
          tasks: undefined,
        });
      }
    }
    if (now < deadlineOf(item)) return state;
    if (isAwayWithRequest(item)) {
      const wait = isProvenItem(state, item) ? {} : { onTarget: undefined };
      return patchQueueItem(state, item.id, { step: 'queued', since: now, ...wait });
    }
    const reason = TIMEOUTS[item.step]?.reason;
    return reason ? failQueueItem(state, item.id, reason, now) : state;
  }

  function settle(): void {
    const devices = ports.devices();
    if (!devices) return;
    const now = ports.now();
    const isFirst = lastSettledAt === null;
    const wasSuspended = isFirst || now - lastSettledAt! > SUSPENDED_GAP_MS;
    lastSettledAt = now;
    const byId = new Map(devices.map((device) => [device.id, device]));
    const selfVersion = ports.selfVersion();
    const arrived = (ports.read()?.items ?? []).filter((item) => {
      const device = byId.get(item.id);
      return item.step !== 'done' && device?.online === true && hasArrived(item, device.version);
    });
    for (const item of ports.read()?.items ?? []) {
      if (isFirst && item.step === 'downloading') unconfirmed.add(item.id);
      if (!isMovingItem(item)) restarted.delete(item.id);
      else if (byId.get(item.id)?.online === false) restarted.add(item.id);
    }
    change((state) => {
      let next: UpdateQueueState | null = expireQueue(state, now);
      for (const item of state.items) {
        if (!next) return null;
        const current = next.items.find((candidate) => candidate.id === item.id);
        if (current) next = settleItem(next, current, byId.get(item.id), now, wasSuspended);
      }
      if (next?.self && !next.self.done && selfVersion && selfVersion !== next.self.from) {
        return { ...next, self: { ...next.self, done: true } };
      }
      return next;
    });
    for (const item of arrived) ports.updated(item.id, byId.get(item.id)?.version ?? null);
  }

  function planDeadline(): void {
    stopDeadline?.();
    stopDeadline = null;
    const state = ports.read();
    if (!state) return;
    const now = ports.now();
    const deadlines = [
      ...state.items.map(deadlineOf),
      ...Object.keys(state.cancels).map((id) => cancelRetryAt.get(id) ?? now + MAX_SYNC_GAP_MS),
    ];
    const next = Math.min(MAX_SYNC_GAP_MS, ...deadlines.map((at) => Math.max(SOON_MS, at - now)));
    stopDeadline = ports.later(() => {
      stopDeadline = null;
      sync();
    }, next);
  }

  function sync(justVisited?: string): void {
    if (disposed || syncing) return;
    syncing = true;
    try {
      settle();
      const state = ports.read();
      const ids = new Set(state?.items.map((item) => item.id));
      for (const id of [...signatures.keys(), ...timers.keys()]) if (!ids.has(id)) forget(id);
      if (!state) return;
      if (runStartedAt !== state.startedAt) {
        runStartedAt = state.startedAt;
        lastGate = { isOpen: false, proven: 0 };
        seen.clear();
        parked.clear();
        repeats.clear();
      }
      const gate = { isOpen: isGateOpen(state), proven: state.proven.length };
      const gateOpened = (gate.isOpen && !lastGate.isOpen) || gate.proven > lastGate.proven;
      lastGate = gate;
      for (const item of state.items) {
        const device = deviceOf(item.id);
        const signature = signatureOf(item);
        const itsTurn = gateOpened && isOpenItem(item) && item.id !== justVisited;
        const changed = itsTurn || signatures.get(item.id) !== signature;
        signatures.set(item.id, signature);
        if (!device || !wantsVisit(state, item, device)) {
          timers.get(item.id)?.();
          timers.delete(item.id);
        } else if (!visiting.has(item.id) && (changed || !timers.has(item.id))) {
          schedule(item.id, 0);
        }
      }
      const wanted = new Set(state.items.filter((item) => isOpenItem(item) || isMovingItem(item)).map(({ id }) => id));
      for (const id of Object.keys(state.cancels)) {
        if (wanted.has(id)) continue;
        const device = deviceOf(id);
        const ready = device?.online && device.controllable && (cancelRetryAt.get(id) ?? 0) <= ports.now();
        if (ready && !cancelling.has(id) && !visiting.has(id)) void runCancel(id);
        else if (!device && ports.isRegistered(id) === false) {
          change((current) => settleQueueCancel(current, id));
        }
      }
    } finally {
      syncing = false;
    }
    planDeadline();
  }

  return {
    sync: () => sync(),
    refresh(): void {
      const state = ports.read();
      if (!state) return;
      for (const item of state.items) {
        if (isOpenItem(item) && !visiting.has(item.id) && timers.has(item.id)) schedule(item.id, 0);
      }
    },
    dispose(): void {
      disposed = true;
      for (const cancel of timers.values()) cancel();
      timers.clear();
      stopDeadline?.();
      stopDeadline = null;
    },
  };
}

export type UpdateQueueRunner = ReturnType<typeof createUpdateQueueRunner>;
