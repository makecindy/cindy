import { MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS } from '@cindy/maker-shared/agent-task';
import { remoteProjectAliases } from './remoteProjectAliases';
import { projectAliasesForSessionList } from '@cindy/maker-shared/project-alias-sync';
/**
 * refreshRemoteDeviceSessions —— 立即(可 await)重拉某被控设备的会话列表(bootstrap / reconcile)。
 *
 * 这是「读被控端真相」的一次性按需拉取。默认用于 listing tier 首拉、reconnect、
 * sessions:created reseed、fork / orca worker / 远程新建会话；周期 anti-entropy 也复用本函数，
 * 但使用 merge 模式，避免有界列表删除窗口外会话。
 *
 * 用 per-device epoch 防乱序:两次重拉乱序 resolve 时,旧的那次结果被丢弃(只接受最新一次),
 * 避免旧 snapshot 覆盖新 snapshot(reconcile 规则)。
 *
 * 瞬态重试(2026-06 真机实测修复):被控端刚上线那一刻,它宣布「在线/可被控」可能**早于**
 * 自身 localDb 迁移完成 —— 此时控制端 listing tier 首拉 `local-db:sessions:list` 会撞
 * 「DbClient not ready」,旧实现静默放弃、永不重试 → 控制端一直显示「设备在、但没有会话」。
 * 现在对一组**瞬态**错误(DbClient 未就绪 / 本机链路未连 / 目标暂离线 / invoke 超时)做有限退避
 * 重试,覆盖被控端启动窗口;对**永久**错误(被控开关关 / channel 不允许)立即放弃,不空转。
 */

import { projectScheduleSidebarIndex } from '../scheduler/lib/projectScheduleSidebarIndex';
import { parseScheduleBindings } from '../scheduler/lib/scheduleBindingIndex';
import type { ScheduleSidebarIndexSnapshot } from '../scheduler/lib/scheduleSidebarIndexRuns';
import { isTeammateTaskSession } from '../../../shared/sessionSource';
import {
  coerceCachedSession,
  MAX_CACHED_DEVICES,
  MAX_CACHED_SESSIONS_PER_DEVICE,
  sessionListActivityTime,
} from '../../../shared/mirrorCacheSessionList';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';
import { readSessionBatch, isSessionListRow as isRemoteSessionListSession } from '@/lib/sessionBatchRead';
import { remoteProjectsStore, type RemoteSessionStatus } from './remoteProjectsStore';
import { removeRemoteSessionActivityEntry } from './remoteSessionActivityStore';
import { unresponsiveDevicesStore } from './unresponsiveDevicesStore';
import type { CachedDeviceSessionsSnapshot } from './mirrorCacheClient';

const log = createLogger('device-link-refresh');

/**
 * 把 store 当前的全部设备分片预收敛为可缓存的快照:按活跃度排序并收敛到与 main 落盘一致的
 * 设备/会话上限,同时做白名单投影、只携带留存会话引用到的 projectAliases,避免每次 1.2s 去抖
 * 经 Electron IPC structuredClone 传输上千条完整 Session 与无关大字段。
 * Main 侧仍独立把 renderer 视为不可信输入并执行完整校验与边界裁剪。
 *
 * 用 `getAllDeviceIds()` 而不是 `getDeviceIds()`:后者只返回 **connected** 分片,于是
 * 「A 设备离线、B 设备刚完成 refresh」时这次整份回写会把 A 从缓存里抹掉,下次冷启动就
 * 再也恢复不出那台离线设备和它的会话 —— 而离线可见恰恰是这份缓存存在的理由
 * (review: codex P1)。断连分片是**有意保留**的,快照必须带上它们。
 */
export function collectSessionListSnapshot(): CachedDeviceSessionsSnapshot[] {
  const snapshots = remoteProjectAliases.getSnapshot();
  const devices: CachedDeviceSessionsSnapshot[] = [];
  for (const deviceId of remoteProjectsStore.getAllDeviceIds()) {
    const byId = new Map<string, Session>();
    for (const session of remoteProjectsStore.getDeviceSessions(deviceId)) {
      if (typeof session?.id !== 'string' || !session.id) continue;
      if (session.status !== 'active' && session.status !== 'archived') continue;
      byId.set(session.id, session);
    }
    const topSessions = [...byId.values()]
      .sort((a, b) => sessionListActivityTime(b) - sessionListActivityTime(a))
      .slice(0, MAX_CACHED_SESSIONS_PER_DEVICE);
    if (topSessions.length === 0) continue;
    const projectAliases = projectAliasesForSessionList(snapshots.get(deviceId), topSessions);
    const sessions: Session[] = [];
    for (const raw of topSessions) {
      const coerced = coerceCachedSession(raw);
      if (coerced) sessions.push(coerced as unknown as Session);
    }
    if (sessions.length === 0) continue;
    devices.push({
      deviceId,
      deviceName: remoteProjectsStore.getDeviceName(deviceId) ?? deviceId,
      sessions,
      ...(projectAliases ? { projectAliases } : {}),
    });
  }
  return devices
    .sort((a, b) => sessionListActivityTime(b.sessions[0]) - sessionListActivityTime(a.sessions[0]))
    .slice(0, MAX_CACHED_DEVICES);
}

/** 与 listing tier 的拉取上限一致(useDeviceLinkRemoteProjects 的 LIST_LIMIT)。 */
const LIST_LIMIT = 200;

/** 与本地侧栏 / local-db:sessions:list 的现行产品上限一致。 */
const ARCHIVED_LIST_LIMIT = 1000;

/** 满窗口时每轮最多补查多少个缺席缓存 id，避免退化成无界 N+1。 */
const MISSING_STATUS_PROBE_LIMIT = 8;

/** 默认重试次数(含首次):退避 250→500→1000→2000→3000ms,总窗口 ~6.75s,覆盖被控端冷启动迁移。 */
const DEFAULT_MAX_ATTEMPTS = 6;

/**
 * 超时类失败(DEVICE_LINK_TIMEOUT)的独立预算(含首次):超时不是快速失败——每次都
 * 吃满隧道超时(sessions:list 现为 12s)。按 DEFAULT_MAX_ATTEMPTS 重试的话,一轮对账
 * 最坏连打 6 个满超时请求(2026-08 弱网实测:30s 超时时代一轮 ~187s,单日 2253 次超时
 * 堆成请求风暴)。超时说明链路不通,原地重试大概率还是超时:只再试 1 次,其余交给
 * 下一轮 reconciler / push / 熔断探测兜底。DbClient not ready 等毫秒级快速失败仍走
 * 完整预算(它们才是这条重试链的原始动机:覆盖被控端冷启动迁移窗口)。
 */
const MAX_TIMEOUT_ATTEMPTS = 2;

/** renderer 看到的是 main IPC 层将 INVOKE_TIMEOUT 映射后的超时码。 */
const TIMEOUT_MARKER = 'DEVICE_LINK_TIMEOUT';

/** 永久错误标记:命中即立即放弃(被控开关关 / channel 不在白名单)—— 重试也不会变。 */
const PERMANENT_MARKERS = ['REMOTE_DISABLED', 'CHANNEL_NOT_ALLOWED'] as const;

/**
 * 可选辅助通道被远端明确拒收(DEVICE_LINK_CHANNEL_NOT_ALLOWED)时的单连接期退避:
 * 避免每次 refresh 对老被控端重复打 local-db:history:query / maker:schedule:* 风暴。
 * key 绑定 (deviceId, channel) 并比对 remoteProjectsStore.getDeviceLifecycleEpoch(deviceId):
 * 设备断连重连/升级后 epoch 递增立即自动重探;同一连接内 10 分钟后也会自愈重探。
 */
const UNSUPPORTED_CHANNEL_BACKOFF_MS = 10 * 60_000;
const unsupportedChannelsByDevice = new Map<string, { lifecycleEpoch: number; at: number }>();

function unsupportedChannelKey(deviceId: string, channel: string): string {
  return `${deviceId}\0${channel}`;
}

function isRemoteChannelBackedOff(deviceId: string, channel: string, lifecycleEpoch: number): boolean {
  const key = unsupportedChannelKey(deviceId, channel);
  const entry = unsupportedChannelsByDevice.get(key);
  if (!entry) return false;
  if (entry.lifecycleEpoch !== lifecycleEpoch || Date.now() - entry.at >= UNSUPPORTED_CHANNEL_BACKOFF_MS) {
    unsupportedChannelsByDevice.delete(key);
    return false;
  }
  return true;
}

function markRemoteChannelUnsupported(deviceId: string, channel: string, lifecycleEpoch: number): void {
  unsupportedChannelsByDevice.set(unsupportedChannelKey(deviceId, channel), {
    lifecycleEpoch,
    at: Date.now(),
  });
}

/**
 * 「访问已被撤销」标记(被控端逐设备黑名单)。bootstrap 期间被撤销(subscribe 已成功、list 被拒)时,
 * 这是个**语义性终态**,不能像普通永久错误那样静默 give-up —— 调用方需据此 handleRevoked(移除设备 +
 * 标记已撤销),否则会继续预取能力并清掉撤销标记,等于无视被控端的明确拒绝。renderer 实际看到的是 main
 * IPC 层映射后的 `[DEVICE_LINK_ACCESS_REVOKED]`(原始 DeviceLinkError('ACCESS_REVOKED') 经映射而来)。
 */
const ACCESS_REVOKED_MARKER = 'DEVICE_LINK_ACCESS_REVOKED';

/**
 * 该远程错误是否「瞬态、值得重试」。永久错误优先(命中即不重试);否则仅当命中已知瞬态标记
 * 才重试,未知错误一律不重试(避免对真正的失败空转)。纯函数,便于单测。
 */
export function isTransientRemoteError(message: string): boolean {
  if (PERMANENT_MARKERS.some((m) => message.includes(m))) return false;
  return MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS.some((m) => message.includes(m));
}

function parseRemoteSessionList(value: unknown, expectedStatus: RemoteSessionStatus): Session[] {
  if (
    !Array.isArray(value) ||
    !value.every((session) => isRemoteSessionListSession(session, expectedStatus))
  ) {
    throw new Error('Invalid remote sessions response');
  }
  // local-db:sessions:list 是跨版本的列表投影；旧端允许缺少新版 Session 的附加字段。
  // 上面的 guard 锁住列表渲染与分组所需的最低形状，store 继续沿用既有 Session 镜像类型。
  return value as unknown as Session[];
}

/** Old hosts omit teammate lanes from sessions:list; their owner-authorized history API already exposes exact links. */
async function readRemoteTeammateTasks(
  deviceId: string, status: RemoteSessionStatus, limit: number, current: () => boolean,
): Promise<Session[]> {
  const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  if (isRemoteChannelBackedOff(deviceId, 'local-db:history:query', lifecycleEpoch)) return [];
  const links = new Map<string, NonNullable<Session['companion']>>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      if (!current()) return [];
      const response = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:history:query', [{
        tool: 'list_sessions', args: { source: 'bot', time_field: 'activity', limit: 200, ...(cursor ? { cursor } : {}) },
      }]) as { ok?: boolean; sessions?: Array<{ id?: unknown; status?: unknown; source?: unknown; companion?: Session['companion'] }>; hasMore?: boolean; nextCursor?: string };
      if (!current() || response?.ok !== true || !Array.isArray(response.sessions)) return [];
      for (const row of response.sessions) {
        if (typeof row.id === 'string' && row.status === status && isTeammateTaskSession(row)
          && typeof row.companion?.id === 'string') links.set(row.id, row.companion);
      }
      if (!response.hasMore || links.size >= limit) break;
      if (!response.nextCursor || cursors.has(response.nextCursor)) return [];
      cursor = response.nextCursor;
      cursors.add(cursor);
    } while (current());
    if (!current() || links.size === 0) return [];
    const rows = await readSessionBatch([...links.keys()].slice(0, limit), deviceId);
    if (!current()) return [];
    return rows.flatMap(({ sessionId, value }) => value && value.source === 'bot' && value.status === status
      ? [{ ...value, companion: links.get(sessionId)! }] : []);
  } catch (error) {
    if (String(error).includes(ACCESS_REVOKED_MARKER)) throw error;
    if (extractRemoteOptionalReadMiss(error, 'local-db:history:query') !== null) {
      markRemoteChannelUnsupported(deviceId, 'local-db:history:query', lifecycleEpoch);
    }
    // Unsupported/offline history must not replace ordinary tasks or cached companion rows.
    return [];
  }
}

/** 退避:250ms 起指数增长,封顶 3000ms。 */
function backoffMs(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 3000);
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface RefreshOptions {
  scope?: 'sessions' | 'schedule' | 'both';
  /** 注入式 sleep(测试用,默认真实 setTimeout)。 */
  sleep?: (ms: number) => Promise<void>;
  /** 最大尝试次数(含首次),默认 DEFAULT_MAX_ATTEMPTS。 */
  maxAttempts?: number;
  /** sessions:list 始终有界，默认 merge；仅已知完整的调用方才可显式 replace。 */
  snapshotMode?: 'replace' | 'merge';
  /** 要读取的远程状态桶；默认 active，archived 仅由侧栏筛选按需触发。 */
  status?: RemoteSessionStatus;
  /** 周期 tick 可弱合并到覆盖同等读取范围的在途 refresh；事件型 refresh 默认强语义补跑。 */
  coalescingMode?: 'strong' | 'weak';
}

/**
 * 重拉结果:
 *  - `ok`:成功落地最新快照;
 *  - `revoked`:被控端在 bootstrap 期间撤销了访问权限 → 调用方应 handleRevoked;
 *  - `superseded`:断连 / 清理等外部状态变化使本次快照失效 → 不是请求失败,等待后续重连;
 *  - `gave-up`:瞬态重试耗尽 / 永久非撤销错误 → 调用方照常收尾(push / reconnect 会兜底补上)。
 */
export type RefreshResult = 'ok' | 'revoked' | 'superseded' | 'gave-up';

type RemoteScheduleIndex = ReturnType<typeof projectScheduleSidebarIndex>;

interface RefreshTask {
  promise: Promise<RefreshResult>;
  lifecycleEpoch: number;
  rerun: boolean;
  rerunEpoch?: number;
  name?: string;
  opts: RefreshOptions;
}

type ScheduleRefreshOptions = Pick<RefreshOptions, 'sleep' | 'maxAttempts' | 'coalescingMode'> & {
  tolerateIndexFailure?: boolean;
  includeBindings?: boolean;
};

interface ScheduleRefreshOutcome {
  result: RefreshResult;
  index?: RemoteScheduleIndex;
  error?: unknown;
  failure?: 'optional-index';
}

interface ScheduleRefreshTask {
  promise: Promise<ScheduleRefreshOutcome>;
  lifecycleEpoch: number;
  rerun: boolean;
  rerunEpoch?: number;
  opts: ScheduleRefreshOptions;
}

const refreshTasks = new Map<string, RefreshTask>();
const scheduleRefreshTasks = new Map<string, ScheduleRefreshTask>();

/** Every schedule index read takes the next sequence number when it starts. */
let scheduleIndexReadSeq = 0;
const lastScheduleIndexRead = new Map<string, { seq: number; startedAt: number }>();

/**
 * The last schedule index read that succeeded for this device. A refresh result of
 * `ok` does not prove the index was read: a weak periodic tick may reuse a
 * sessions-only refresh, and scope `both` tolerates an index failure. Compare `seq`
 * with {@link remoteScheduleIndexReadSeq} taken earlier to know whether a read started
 * after that point.
 */
export function remoteScheduleIndexLastRead(deviceId: string): { seq: number; startedAt: number } | undefined {
  return lastScheduleIndexRead.get(deviceId);
}

export function remoteScheduleIndexReadSeq(): number {
  return scheduleIndexReadSeq;
}

function refreshTaskKey(deviceId: string, status: RemoteSessionStatus): string {
  return `${deviceId}\u0000${status}`;
}

/**
 * 满窗口缺席行的轮询队列(per-device + status)。不能用 snapshot epoch 推导数组下标：前一轮
 * 确认终态并移除候选后，数组会收缩，重算下标会跳过紧邻项。队列在每轮开始时与当前
 * missing ids 对账，保留旧轮询顺序、移除已不缺席项，并把新缺席项追加到队尾。
 */
const missingStatusProbeQueues = new Map<string, string[]>();

function reconcileMissingStatusProbeQueue(
  queueKey: string,
  missingSessionIds: readonly string[],
): string[] {
  if (missingSessionIds.length === 0) {
    missingStatusProbeQueues.delete(queueKey);
    return [];
  }
  const missingIds = new Set(missingSessionIds);
  const previous = missingStatusProbeQueues.get(queueKey) ?? [];
  const queuedIds = new Set<string>();
  const queue: string[] = [];
  for (const sessionId of previous) {
    if (!missingIds.has(sessionId) || queuedIds.has(sessionId)) continue;
    queuedIds.add(sessionId);
    queue.push(sessionId);
  }
  for (const sessionId of missingSessionIds) {
    if (queuedIds.has(sessionId)) continue;
    queuedIds.add(sessionId);
    queue.push(sessionId);
  }
  missingStatusProbeQueues.set(queueKey, queue);
  return queue;
}

/** A completion notification can reach the controller before its schedule mirror updates. */
export async function readRemoteScheduleIndex(deviceId: string) {
  const raw = await window.electronAPI.deviceLink.invoke(deviceId, 'maker:schedule:list-sidebar-index-runs', []);
  const snapshot = raw as Partial<ScheduleSidebarIndexSnapshot> | null;
  if (!Array.isArray(snapshot?.runs)) throw new Error('Invalid remote schedule index');
  return projectScheduleSidebarIndex(snapshot.runs);
}

export type ReadAndSyncRemoteScheduleIndexResult =
  | { status: 'ok'; index: RemoteScheduleIndex }
  | { status: 'superseded' };

/**
 * Read the owning device's authoritative schedule run index and commit it into
 * the local mirror in one round-trip, sharing schedule single-flight & epoch
 * fencing so no-op mark-read actions do not need a second full-index fetch.
 */
export async function readAndSyncRemoteScheduleIndex(
  deviceId: string,
): Promise<ReadAndSyncRemoteScheduleIndexResult> {
  if (unresponsiveDevicesStore.has(deviceId)) {
    throw new Error('DEVICE_UNRESPONSIVE');
  }
  const readOnce = () =>
    refreshRemoteDeviceSchedule(deviceId, {
      includeBindings: false,
      maxAttempts: 1,
      tolerateIndexFailure: false,
    });
  let outcome = await readOnce();
  if (outcome.result === 'superseded' && remoteProjectsStore.getDeviceIds().includes(deviceId)) {
    outcome = await readOnce();
  }
  if (outcome.result === 'ok' && outcome.index) {
    return { status: 'ok', index: outcome.index };
  }
  if (outcome.result === 'superseded') {
    return { status: 'superseded' };
  }
  if (outcome.error !== undefined) throw outcome.error;
  throw new Error(
    outcome.result === 'revoked' ? `[${ACCESS_REVOKED_MARKER}]` : 'DEVICE_UNRESPONSIVE',
  );
}

export async function refreshRemoteDeviceSessions(
  deviceId: string,
  name?: string,
  opts: RefreshOptions = {},
): Promise<RefreshResult> {
  // The main-process probe owns recovery while the circuit is open. Preserve
  // the mirror and avoid starting another listing/retry chain in every window.
  if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
  if (opts.scope === 'schedule') {
    return (await refreshRemoteScheduleMirror(deviceId, opts)).result;
  }
  if (opts.scope !== 'both') {
    return refreshRemoteDeviceSessionsOnly(deviceId, name, opts);
  }
  const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  const sessionsResult = await refreshRemoteDeviceSessionsOnly(deviceId, name, opts);
  if (sessionsResult !== 'ok') return sessionsResult;
  if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch) return 'superseded';
  if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
  const scheduleOutcome = await refreshRemoteDeviceSchedule(deviceId, {
    sleep: opts.sleep,
    maxAttempts: opts.maxAttempts,
    coalescingMode: opts.coalescingMode,
    tolerateIndexFailure: true,
    includeBindings: true,
  });
  if (scheduleOutcome.result === 'revoked' || scheduleOutcome.result === 'superseded') return scheduleOutcome.result;
  if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
  return scheduleOutcome.failure === 'optional-index' ? 'ok' : scheduleOutcome.result;
}

async function refreshRemoteDeviceSessionsOnly(
  deviceId: string,
  name?: string,
  opts: RefreshOptions = {},
): Promise<RefreshResult> {
  if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
  const status = opts.status ?? 'active';
  const taskKey = refreshTaskKey(deviceId, status);
  const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  const existing = refreshTasks.get(taskKey);
  if (existing) {
    if (existing.lifecycleEpoch !== lifecycleEpoch) {
      // Keep the physical request single-flight across disable/re-enable. A new
      // caller may retry after it settles; the cancelled caller cannot do so.
      await existing.promise;
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch)
        return 'superseded';
      return refreshRemoteDeviceSessionsOnly(deviceId, name, opts);
    }
    const requestedSnapshotMode = opts.snapshotMode ?? 'merge';
    // periodic tick 是弱语义：已有任意 refresh 在途时直接复用，不能每个 interval tick
    // 都 bump epoch 让慢请求自取消。bootstrap/reseed 等事件型 refresh 仍走强语义补跑。
    if (opts.coalescingMode === 'weak') return existing.promise;

    existing.rerun = true;
    existing.name = name ?? existing.name;
    existing.opts = {
      ...existing.opts,
      ...opts,
      scope: 'sessions',
      // 显式 replace 是更强的 snapshot 覆盖要求，不能被后续 merge 降级；默认的事件型
      // refresh 则保持安全的有界 merge，并通过上面的强 coalescing 语义确保补跑。
      snapshotMode:
        (existing.opts.snapshotMode ?? 'merge') === 'replace' || requestedSnapshotMode === 'replace'
          ? 'replace'
          : 'merge',
      // 走到这里的一定不是弱周期 tick；补跑按事件语义带 fresh。
      coalescingMode: undefined,
    };
    // 先让当前 in-flight snapshot 失效,否则它可能在排队的补跑开始前覆盖 push 带来的新状态。
    existing.rerunEpoch = remoteProjectsStore.nextSnapshotEpoch(deviceId, status);
    return existing.promise;
  }

  const task: RefreshTask = {
    promise: Promise.resolve('gave-up'),
    lifecycleEpoch,
    rerun: false,
    name,
    opts: { ...opts, scope: 'sessions' },
  };
  refreshTasks.set(taskKey, task);
  task.promise = drainRefreshTask(deviceId, taskKey, task);
  return task.promise;
}

async function drainRefreshTask(
  deviceId: string,
  taskKey: string,
  task: RefreshTask,
): Promise<RefreshResult> {
  let result: RefreshResult = 'gave-up';
  try {
    do {
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== task.lifecycleEpoch)
        return 'superseded';
      task.rerun = false;
      result = await runRefreshRemoteDeviceSessions(deviceId, task.name, task.opts);
      // revoked 是被控端明确拒绝,不再补跑排队请求。
      if (result === 'revoked') return result;
      // Disconnect/remove/clear must cancel queued work as well as the in-flight
      // snapshot. A new reconnect refresh can explicitly queue a newer epoch.
      if (
        task.rerun &&
        task.rerunEpoch !== undefined &&
        !remoteProjectsStore.isLatestSnapshotEpoch(deviceId, task.rerunEpoch, task.opts.status ?? 'active')
      ) {
        return 'superseded';
      }
    } while (task.rerun);
    return result;
  } finally {
    if (refreshTasks.get(taskKey) === task) refreshTasks.delete(taskKey);
  }
}

export function refreshRemoteScheduleMirror(
  deviceId: string,
  opts: Pick<RefreshOptions, 'sleep' | 'maxAttempts' | 'coalescingMode'> = {},
): Promise<ScheduleRefreshOutcome> {
  return refreshRemoteDeviceSchedule(deviceId, opts);
}

async function refreshRemoteDeviceSchedule(
  deviceId: string,
  opts: ScheduleRefreshOptions = {},
): Promise<ScheduleRefreshOutcome> {
  if (unresponsiveDevicesStore.has(deviceId)) return { result: 'gave-up' };
  const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  const existing = scheduleRefreshTasks.get(deviceId);
  if (existing) {
    if (existing.lifecycleEpoch !== lifecycleEpoch) {
      await existing.promise;
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch)
        return { result: 'superseded' };
      return refreshRemoteDeviceSchedule(deviceId, opts);
    }
    const prevAttempts = existing.opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const nextAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (opts.coalescingMode === 'weak') {
      const coversRequest =
        (opts.includeBindings === false || existing.opts.includeBindings !== false) &&
        (opts.tolerateIndexFailure || !existing.opts.tolerateIndexFailure) &&
        prevAttempts >= nextAttempts;
      if (coversRequest) return existing.promise;
      const outcome = await existing.promise;
      if (outcome.result === 'revoked' || outcome.result === 'superseded') return outcome;
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch)
        return { result: 'superseded' };
      return refreshRemoteDeviceSchedule(deviceId, opts);
    }

    existing.rerun = true;
    existing.opts = {
      sleep: opts.sleep ?? existing.opts.sleep,
      maxAttempts: Math.max(prevAttempts, nextAttempts),
      coalescingMode: undefined,
      // Strict callers must never have their index failure swallowed by a looser caller.
      tolerateIndexFailure: Boolean(existing.opts.tolerateIndexFailure && opts.tolerateIndexFailure),
      includeBindings: Boolean(
        (existing.opts.includeBindings ?? true) || (opts.includeBindings ?? true),
      ),
    };
    existing.rerunEpoch = remoteProjectsStore.nextScheduleSnapshotEpoch(deviceId);
    return existing.promise;
  }

  const task: ScheduleRefreshTask = {
    promise: Promise.resolve({ result: 'gave-up' }),
    lifecycleEpoch,
    rerun: false,
    opts: { ...opts },
  };
  scheduleRefreshTasks.set(deviceId, task);
  task.promise = drainScheduleRefreshTask(deviceId, task);
  return task.promise;
}

async function drainScheduleRefreshTask(
  deviceId: string,
  task: ScheduleRefreshTask,
): Promise<ScheduleRefreshOutcome> {
  let outcome: ScheduleRefreshOutcome = { result: 'gave-up' };
  try {
    do {
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== task.lifecycleEpoch)
        return { result: 'superseded' };
      task.rerun = false;
      outcome = await runRefreshRemoteDeviceSchedule(deviceId, task.opts);
      if (outcome.result === 'revoked') return outcome;
      if (
        task.rerun &&
        task.rerunEpoch !== undefined &&
        !remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, task.rerunEpoch)
      ) {
        return { result: 'superseded' };
      }
    } while (task.rerun);
    return outcome;
  } finally {
    if (scheduleRefreshTasks.get(deviceId) === task) scheduleRefreshTasks.delete(deviceId);
  }
}

async function probeMissingSessionStatuses(
  deviceId: string,
  epoch: number,
  missingSessionIds: readonly string[],
  status: RemoteSessionStatus,
): Promise<void> {
  const queueKey = refreshTaskKey(deviceId, status);
  const queue = reconcileMissingStatusProbeQueue(queueKey, missingSessionIds);
  if (queue.length === 0) return;
  const count = Math.min(MISSING_STATUS_PROBE_LIMIT, queue.length);
  const candidates = queue.slice(0, count);
  const snapshots = new Map(
    remoteProjectsStore.getDeviceSessions(deviceId).map((session) => [session.id, session]),
  );
  const results = await readSessionBatch(candidates, deviceId);
  // 更强的 refresh / remove / disconnect 已使本轮失效时，不应用迟到的补查结果。
  if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)) return;
  const terminalIds = new Set<string>();
  for (const result of results) {
    // A live push accepted while this GET was in flight is newer than its
    // snapshot. Do not roll its model/status back; the next tick can reconcile.
    const current = remoteProjectsStore
      .getDeviceSessions(deviceId)
      .find((session) => session.id === result.sessionId);
    if (current !== snapshots.get(result.sessionId)) continue;
    if (result.errorCode === 'NOT_FOUND') {
      terminalIds.add(result.sessionId);
      remoteProjectsStore.applyPatch(deviceId, result.sessionId, { status: 'deleted' });
      removeRemoteSessionActivityEntry(result.sessionId, deviceId);
      continue;
    }
    if (!result.value || typeof result.value !== 'object') continue;
    const session = result.value as Partial<Session>;
    if (session.id !== result.sessionId) continue;
    if (session.status === 'deleted' || (status === 'active' && session.status === 'archived')) {
      terminalIds.add(result.sessionId);
      remoteProjectsStore.applyPatch(deviceId, result.sessionId, {
        status: session.status,
        updatedAt: session.updatedAt,
      });
      removeRemoteSessionActivityEntry(result.sessionId, deviceId);
      continue;
    }
    // sessions:get 返回缺席行时同样是权威快照，回填 title / pinnedAt / model 等
    // 元数据；否则丢失 patched push 后会永久保留旧字段。
    if (session.status !== status) terminalIds.add(result.sessionId);
    remoteProjectsStore.applyPatch(deviceId, result.sessionId, { ...session });
  }
  const nextQueue = [
    ...queue.slice(count),
    ...candidates.filter((sessionId) => !terminalIds.has(sessionId)),
  ];
  if (nextQueue.length === 0) {
    missingStatusProbeQueues.delete(queueKey);
  } else {
    missingStatusProbeQueues.set(queueKey, nextQueue);
  }
}

async function runRefreshRemoteDeviceSessions(
  deviceId: string,
  name?: string,
  opts: RefreshOptions = {},
): Promise<RefreshResult> {
  const sleep = opts.sleep ?? realSleep;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const status = opts.status ?? 'active';
  const listLimit = status === 'archived' ? ARCHIVED_LIST_LIMIT : LIST_LIMIT;
  const deviceName = name ?? remoteProjectsStore.getDeviceName(deviceId) ?? deviceId;
  const epoch = remoteProjectsStore.nextSnapshotEpoch(deviceId, status);
  let timeoutAttempts = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
    // 被一次更新的重拉取代(期间又发起了新的 refresh)→ 停手,交给那一次(也避免无谓重试)。
    if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)) return 'superseded';
    try {
      if (opts.scope !== 'schedule') {
        const value = await window.electronAPI.deviceLink.invoke(
          deviceId,
          'local-db:sessions:list',
          [
            listLimit,
            status,
            {
              includePinned: true,
              // 周期 tick 保持单飞；created / bootstrap 等事件重拉必须绕开写前查询。
              ...(opts.coalescingMode === 'weak' ? {} : { fresh: true }),
            },
          ],
          { background: status === 'archived' || opts.coalescingMode === 'weak' },
        );
        // 乱序保护:本次拉取已不是最新一次 → 丢弃,别覆盖更新的结果。
        if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status))
          return 'superseded';
        const ordinary = parseRemoteSessionList(value, status);
        // Optional old-host history may span many pages. Publish the successful
        // ordinary read now; reconcile removals only after discovery completes.
        remoteProjectsStore.mergeDeviceSessions(deviceId, deviceName, ordinary, status);
        const teammateTasks = await readRemoteTeammateTasks(deviceId, status, listLimit,
          () => remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status));
        if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)) return 'superseded';
        const sessions = [...new Map([...teammateTasks, ...ordinary].map(session => [session.id, session])).values()];
        // Companions are fetched by resource:get + sessions:get, not by the
        // ordinary task list. Keep their live state and reconcile them by id,
        // even when the ordinary list is empty or is a full replacement.
        const incomingIds = new Set(sessions.map((session) => session.id));
        const missingSessions = remoteProjectsStore
          .getDeviceSessions(deviceId, status)
          .filter((session) => !incomingIds.has(session.id));
        const missingCompanionIds = missingSessions
          .filter((session) => session.source === 'bot')
          .map((session) => session.id);
        if ((opts.snapshotMode ?? 'merge') === 'merge') {
          const missingSessionIds = missingSessions.map((session) => session.id);
          // archived 使用与本地侧栏一致的 1000 条产品窗口，可直接替换并清掉断线期间的
          // 删除 / 取消归档陈旧行；active 仍保持 200 条轻量窗口，满窗时有界补查缺席缓存。
          if (status === 'archived' || sessions.length < LIST_LIMIT) {
            if (status === 'active') {
              for (const session of missingSessions) {
                if (session.source !== 'bot')
                  removeRemoteSessionActivityEntry(session.id, deviceId);
              }
            }
            remoteProjectsStore.setDeviceSessions(deviceId, deviceName, sessions, status, ordinary.length < listLimit);
            await probeMissingSessionStatuses(deviceId, epoch, missingCompanionIds, status);
          } else {
            remoteProjectsStore.mergeDeviceSessions(deviceId, deviceName, sessions, status);
            if (status === 'active') {
              await probeMissingSessionStatuses(deviceId, epoch, missingSessionIds, status);
            }
          }
        } else {
          remoteProjectsStore.setDeviceSessions(deviceId, deviceName, sessions, status, ordinary.length < listLimit);
          await probeMissingSessionStatuses(deviceId, epoch, missingCompanionIds, status);
        }
      }
      return remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)
        ? 'ok'
        : 'superseded';
    } catch (err) {
      if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)) {
        return 'superseded';
      }
      const message = err instanceof Error ? err.message : String(err);
      // 访问被撤销:语义性终态,不重试、也不静默 give-up —— 让调用方 handleRevoked(见 ACCESS_REVOKED_MARKER)。
      if (message.includes(ACCESS_REVOKED_MARKER)) {
        log.debug(`refreshRemoteDeviceSessions access revoked for ${deviceId.slice(0, 8)}`);
        return 'revoked';
      }
      // 超时单独记账:它每次都吃满隧道超时,不能像快速失败那样按完整预算原地重试。
      if (message.includes(TIMEOUT_MARKER)) timeoutAttempts++;
      const canRetry =
        attempt < maxAttempts - 1 &&
        timeoutAttempts < MAX_TIMEOUT_ATTEMPTS &&
        isTransientRemoteError(message);
      if (!canRetry) {
        // 永久错误 / 重试耗尽:放弃(push / 下一次 reconnect 仍会兜底补上,只是慢一拍)。
        log.debug(`refreshRemoteDeviceSessions gave up for ${deviceId.slice(0, 8)}`, err);
        return 'gave-up';
      }
      log.debug(
        `refreshRemoteDeviceSessions transient for ${deviceId.slice(0, 8)} (attempt ${attempt + 1}/${maxAttempts}), retrying`,
        message,
      );
      await sleep(backoffMs(attempt));
    }
  }
  return 'gave-up';
}

function scheduleDeviceFailure(error: unknown): 'revoked' | 'gave-up' | undefined {
  const code = extractIpcError(error)?.code;
  if (code === ACCESS_REVOKED_MARKER || String(error).includes(ACCESS_REVOKED_MARKER)) return 'revoked';
  if (code === 'DEVICE_LINK_DEVICE_UNRESPONSIVE') return 'gave-up';
  return undefined;
}

async function runRefreshRemoteDeviceSchedule(
  deviceId: string,
  opts: ScheduleRefreshOptions = {},
): Promise<ScheduleRefreshOutcome> {
  const sleep = opts.sleep ?? realSleep;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const epoch = remoteProjectsStore.nextScheduleSnapshotEpoch(deviceId);
  let timeoutAttempts = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (unresponsiveDevicesStore.has(deviceId)) return { result: 'gave-up' };
    if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch))
      return { result: 'superseded' };
    let optionalIndexFailure = false;
    try {
      const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
      let scheduleIndexError: unknown;
      let committedIndex: RemoteScheduleIndex | undefined;
      if (isRemoteChannelBackedOff(deviceId, 'maker:schedule:list-sidebar-index-runs', lifecycleEpoch)) {
        scheduleIndexError = new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] cached unsupported');
      } else {
        const pendingIndex = remoteProjectsStore.beginDeviceScheduleIndexRead(deviceId);
        try {
          const indexRead = { seq: ++scheduleIndexReadSeq, startedAt: Date.now() };
          const index = await readRemoteScheduleIndex(deviceId);
          if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch))
            return { result: 'superseded' };
          if (!pendingIndex.commit(index)) return { result: 'superseded' };
          committedIndex = index;
          if (indexRead.seq > (lastScheduleIndexRead.get(deviceId)?.seq ?? 0)) {
            lastScheduleIndexRead.set(deviceId, indexRead);
          }
        } catch (error) {
          // Older peers may not expose this existing channel. Keep the last mirror;
          // failure of optional schedule metadata must not hide a valid session list.
          if (scheduleDeviceFailure(error)) throw error;
          if (extractRemoteOptionalReadMiss(error, 'maker:schedule:list-sidebar-index-runs') !== null) {
            markRemoteChannelUnsupported(
              deviceId,
              'maker:schedule:list-sidebar-index-runs',
              lifecycleEpoch,
            );
          }
          scheduleIndexError = error;
          log.debug('remote schedule index unavailable');
        } finally {
          pendingIndex.release();
        }
      }
      // 与现有首拉、重连及 schedule push 共用刷新与代次保护，每设备一份列表。
      // 不能从 run 索引猜绑定：尚未首次运行、绑定多个调度、解除绑定都需要当前列表。
      if (
        opts.includeBindings !== false &&
        !isRemoteChannelBackedOff(deviceId, 'maker:schedule:list', lifecycleEpoch)
      ) {
        try {
          if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch))
            return { result: 'superseded' };
          if (unresponsiveDevicesStore.has(deviceId)) return { result: 'gave-up' };
          const raw = await window.electronAPI.deviceLink.invoke(
            deviceId, 'maker:schedule:list', [null, { sessionBindings: true }],
          );
          if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch))
            return { result: 'superseded' };
          remoteProjectsStore.setDeviceScheduleBindings(deviceId, parseScheduleBindings(raw));
        } catch (error) {
          if (scheduleDeviceFailure(error)) throw error;
          if (extractRemoteOptionalReadMiss(error, 'maker:schedule:list') !== null) {
            markRemoteChannelUnsupported(deviceId, 'maker:schedule:list', lifecycleEpoch);
          }
          // 辅助信息读取失败保留上次镜像；后续既有 push/重连重查，不影响任务列表。
          log.debug('remote schedule bindings unavailable');
        }
      }
      // 老端的 run 索引不可用也不阻止读取绑定；索引自身仍沿用原有失败处理。
      if (scheduleIndexError && !opts.tolerateIndexFailure) {
        optionalIndexFailure = true;
        throw scheduleIndexError;
      }
      return remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch)
        ? { result: 'ok', index: committedIndex }
        : { result: 'superseded' };
    } catch (err) {
      if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch)) {
        return { result: 'superseded' };
      }
      const deviceFailure = scheduleDeviceFailure(err);
      if (deviceFailure) return { result: deviceFailure, error: err };
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes(TIMEOUT_MARKER)) timeoutAttempts++;
      const canRetry =
        attempt < maxAttempts - 1 &&
        timeoutAttempts < MAX_TIMEOUT_ATTEMPTS &&
        isTransientRemoteError(message);
      if (!canRetry) {
        log.debug(`refreshRemoteDeviceSchedule gave up for ${deviceId.slice(0, 8)}`, err);
        return { result: 'gave-up', error: err, ...(optionalIndexFailure ? { failure: 'optional-index' } : {}) };
      }
      log.debug(
        `refreshRemoteDeviceSchedule transient for ${deviceId.slice(0, 8)} (attempt ${attempt + 1}/${maxAttempts}), retrying`,
        message,
      );
      await sleep(backoffMs(attempt));
    }
  }
  return { result: 'gave-up' };
}
