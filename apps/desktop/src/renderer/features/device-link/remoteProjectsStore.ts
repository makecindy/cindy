import { normalizeTaskTags, reconcileTaskTags } from '@cindy/maker-shared';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { projectSessionWithOfflineInboxIntent } from '@cindy/maker-shared/offline-inbox-intent';
import {
  getOfflineInboxIntent,
  subscribeOfflineInboxIntents,
} from './offlineInboxIntentsStore';
/**
 * remoteProjectsStore —— 控制端「远程项目」内存层(device-link 跨设备远程控制)。
 * ---------------------------------------------------------------------------
 * 设计目标:把被控设备的会话作为**额外项目**融入本地侧边栏,长得跟本机项目一样,
 * 只在标题旁多一个设备 icon。
 *
 * 关键原则(被控端 = 单一真相源,控制端 = 纯镜像):
 *  - **控制端零权威状态**:远端会话只活在这里的内存里,永不写本地 SQLite(被控端
 *    DB 才是数据真相)。断链 / 设备下线时保留最近一次快照并标成 disconnected,
 *    让 All Sessions 稳定;明确撤销 / 关闭控制 / 删除才移除。**不做任何乐观预测 / 本地覆盖**——
 *    视图 = f(bootstrap snapshot + 被控端 push 流):
 *      · snapshot(`setDeviceSessions`):active 常驻同步；archived 由侧栏筛选按需同步，
 *        两个状态桶只替换自身、互不覆盖。
 *      · anti-entropy(`mergeDeviceSessions`):周期满窗口列表先更新命中行并保留窗口外会话，
 *        再由 refresh 层有界补查缺席 id 的终态；未满窗口则可直接安全替换。
 *      · 增量(`applyPatch`):收到被控端 `local-db:sessions:patched` push 时就地幂等合并;
 *        status=deleted → 移出分片；active/archived → 在状态桶间迁移。
 *      · 新建(`requestRemoteReseed`):`sessions:created` push 无 row 数据 → 触发该设备重拉。
 *    唯一例外是**投影层**的三个叠加层:标题预览(`setPendingTitlePreview`)只在权威
 *    标题仍是系统占位(默认名 / fork 占位 / 本端登记过的合成占位)时顶替显示;首条发送
 *    时刻(`setPendingFirstSend`)只在权威 userSendAt 仍为空时补上。被控端写下真实值
 *    一到就自动让位。归档 / 恢复(`beginPendingStatus`)在写库往返期间先把行换桶,
 *    失败回滚、成功后由写库之后的新列表确认让位。分片数据仍是纯镜像。
 *  - **复用本地渲染管线**:每条 session 注入 `deviceLinkDeviceId/Name/ConnectionStatus`
 *    后喂给 `groupSessions`。
 *  - **origin 注册表**:`sessionId → deviceId`(`getSessionDeviceId`),供传输层 / SessionView 用。
 *  - **冷启动首屏借冷缓存**(`hydrateFromCache`):列表快照落在 main 的 userData
 *    (`main/device-link/mirrorCacheStore.ts`),冷启动时先画上次看到的行,免得侧边栏
 *    等一次 bootstrap 往返才出现远程项目。这不动摇「零权威状态」:种入的分片一律标
 *    **connecting**(缓存不是 live 设备:画成「检测中」而不是离线,写操作照样被挡;link 迟迟
 *    不上线由接入器的宽限期降为 disconnected)、只在该设备还没有分片时种入；缓存不标记任何
 *    状态桶已权威加载，active bootstrap 与 archived 按需请求仍会分别校准。设备已不合格时由既有
 *    `resolveIneligibleRemoteProjectAction`(它的 `hasCachedShard` 判据)收敛为
 *    disconnect / remove。缓存永不参与写路径。
 *
 * 模块级 vanilla store + useSyncExternalStore;`getMergedRemoteSessions()` 返回缓存引用,
 * 仅在分片真正变化时才换新数组(满足 getSnapshot 引用稳定性,否则无限重渲染)。
 */

import { useCallback, useSyncExternalStore } from 'react';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import type { DeviceLinkConnectionStatus, Session } from '@/lib/ccAgent.types';
import { areSessionsStructurallyEqual } from '@/lib/reconcileSessionIdentity';
import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import type { ListStatusFilter } from '@/lib/sessionService';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';
import type { AutomationScheduleSessionInfo } from '../cc-agent/lib/automationSidebarGrouping';
import { buildBindingMap, type ScheduleBinding } from '../scheduler/lib/scheduleBindingIndex';
import { clearCachedMessages } from './mirrorCacheClient';
import { removeRemoteSessionActivityEntry } from './remoteSessionActivityStore';
import { getStickySessionDeviceId } from './stickySessionOrigin';

export type RemoteSessionStatus = Exclude<ListStatusFilter, 'all'>;

/** 单台被控设备的内存分片。 */
interface DeviceShard {
  deviceId: string;
  deviceName: string;
  connectionStatus: DeviceLinkConnectionStatus;
  /** 已打 device-link origin 标记的远端会话(可直接进 groupSessions)。 */
  sessions: Session[];
  /** 已拿到过权威列表的状态桶；空数组同样需要被记住，避免每次渲染都重复拉取。 */
  loadedStatuses: Set<RemoteSessionStatus>;
  completeStatuses: Set<RemoteSessionStatus>;
  scheduleIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  scheduleBindings?: ReadonlyMap<string, ScheduleBinding[]>;
}

const EMPTY_SCHEDULE_BINDINGS: readonly ScheduleBinding[] = Object.freeze([]);
/** Display-only until the creating host returns. Never feed these rows to the mirror cache. */
export type CreationPreview = {
  row: Session;
  message: import('@/lib/makerChatStore').ChatMessage;
  /** Distinguishes local worktree checkout from ordinary task startup in the status footer. */
  kind?: 'task' | 'worktree';
  handedOff?: boolean;
  dispatching?: boolean;
  editAfterFailure?: () => void;
};
const creationPreviews = new Map<string, CreationPreview>();
const shards = new Map<string, DeviceShard>();
// A read only needs timing pushes that arrive before it settles.
const pendingScheduleIndexTimings = new Map<string, Map<string, number>>();
let mergedScheduleIndex: ReadonlyMap<string, AutomationScheduleSessionInfo> = new Map();
let unreadScheduleRows: ReadonlySet<string> = new Set();
let failedScheduleRows: ReadonlySet<string> = new Set();
function recomputeScheduleIndex(): void {
  const next = new Map<string, AutomationScheduleSessionInfo>();
  const nextUnreadRows = new Set<string>();
  const nextFailedRows = new Set<string>();
  for (const shard of shards.values()) {
    for (const [id, info] of shard.scheduleIndex ?? []) {
      const hasActiveFollowUp = shard.scheduleBindings?.get(id)?.some(binding => binding.status === 'active');
      next.set(id, hasActiveFollowUp ? { ...info, hasActiveFollowUp } : info);
      const row = sessionRowKey({ id, deviceLinkDeviceId: shard.deviceId });
      if (info.hasUnreadRun) nextUnreadRows.add(row);
      if (info.hasUnreadFailedRun) nextFailedRows.add(row);
    }
  }
  if (JSON.stringify([...next]) !== JSON.stringify([...mergedScheduleIndex]))
    mergedScheduleIndex = next;
  if (nextUnreadRows.size !== unreadScheduleRows.size || [...nextUnreadRows].some(key => !unreadScheduleRows.has(key)))
    unreadScheduleRows = nextUnreadRows;
  if (nextFailedRows.size !== failedScheduleRows.size || [...nextFailedRows].some(key => !failedScheduleRows.has(key)))
    failedScheduleRows = nextFailedRows;
}
function applyScheduleTimings(
  index: ReadonlyMap<string, AutomationScheduleSessionInfo>,
  timings: ReadonlyMap<string, number>,
): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  if (timings.size === 0) return index;
  let next: Map<string, AutomationScheduleSessionInfo> | undefined;
  for (const [sessionId, info] of index) {
    const nextFireAt = timings.get(info.scheduleId);
    if (nextFireAt === undefined || nextFireAt === info.nextFireAt) continue;
    next ??= new Map(index);
    next.set(sessionId, {
      ...info,
      nextFireAt,
      ...(info.latestFailedRun && info.scheduleStatus === 'active'
        ? { latestFailedRun: { ...info.latestFailedRun, nextFireAt } }
        : {}),
    });
  }
  return next ?? index;
}
const subs = new Set<() => void>();
// A cold renderer has not read its cache or discovered devices yet. An empty
// bootstrap set during this phase must not be mistaken for a completed lookup.
let initialDiscoverySettled = false;
let initialDiscoveryGeneration = 0;
/**
 * 正在读取任务快照的设备。它与 shard 是否存在独立：重连或手动重试时可以
 * 一边保留旧快照、一边明确告知用户「正在重新读取」。
 */
let bootstrapLoadingDeviceIds: ReadonlySet<string> = new Set();
/** 按需读取归档桶的设备；与 active bootstrap 分开，避免并发请求互相提前清 loading。 */
let archivedLoadingDeviceIds: ReadonlySet<string> = new Set();
/**
 * 最新一轮 bootstrap 以永久错误或重试耗尽告终的设备。这不是「权威空列表」；
 * 即使还保留旧 shard，UI 也必须标明读取失败。下一轮 bootstrap 开始时转 loading，
 * 成功 snapshot 才回到 ready。
 *
 * 两个集合都用不可变 Set 快照，保证 useSyncExternalStore 在内容不变时引用稳定。
 */
let bootstrapFailedDeviceIds: ReadonlySet<string> = new Set();
/** 最新一次 archived 按需读取失败的设备；独立于 active bootstrap failure。 */
let archivedFailedDeviceIds: ReadonlySet<string> = new Set();
/**
 * 设备改名通知订阅(deviceId → 新名)。设备名走 REST PATCH(Device.name,不进 sessions 表),
 * 服务端不广播 presence;listing tier 把设备名缓存在自己的 eligible 表,改名时同步通知接入器
 * 对齐缓存名,避免下一轮拉取用旧名回填。这与「会话真相」无关,是设备元数据的即时性补丁。
 */
const renameSubs = new Set<(deviceId: string, name: string) => void>();
/**
 * 远端会话「已消失」通知订阅(sessionId)。被控端删除任务、设备被移除这两条路径都不经过本机
 * `sessionsStore`(它们的生命周期只走 `applyPatch`),而窗口内拿着 sessionId 的旁路状态
 * (如任务浏览栈)必须能跟着摘掉死目标,否则后退会把用户送到一个已经打不开的任务上。
 */
const removedSubs = new Set<(sessionId: string) => void>();

function emitRemoved(sessionId: string): void {
  for (const fn of removedSubs) fn(sessionId);
}

type RemoteSessionPatchListener = (
  deviceId: string,
  sessionId: string,
  patch: Partial<Session>,
) => void;
/**
 * 远端会话 patch 订阅（含不在当前有界分片窗口内的任务）。与 `sessionsStore.subscribePatches`
 * 对称，供搜索结果等旁路视图即时同步窗口外远端任务的归档/恢复/重命名/置顶/删除状态。
 */
const patchSubs = new Set<RemoteSessionPatchListener>();

function emitPatched(deviceId: string, sessionId: string, patch: Partial<Session>): void {
  for (const fn of patchSubs) fn(deviceId, sessionId, patch);
}

type SnoozeFields = Pick<Session, 'snoozedUntil' | 'snoozedAt'>;
type SnoozeObservation = SnoozeFields | 'membership-conflict';
type SnoozeEvidence = SnoozeObservation | 'mixed';
type SnoozeFence = {
  deviceId: string;
  sessionId: string;
  epoch: number;
  source: 'write' | 'push';
  state: 'pending' | 'conflicted' | 'ready' | 'reconciling' | 'settled' | 'superseded';
  writeFinished: boolean;
  expected?: SnoozeFields;
  observation?: SnoozeEvidence;
  unconfirmedOnFailure?: SnoozeEvidence;
};
const snoozeFences = new Set<SnoozeFence>();
const pendingSnoozeSnapshots = new Set<{
  deviceId: string;
  fences: Map<string, SnoozeFence | undefined>;
}>();
type SnoozeSnapshot = {
  protects: (sessionId: string) => boolean;
  observe: (sessionId: string, observed: SnoozeObservation) => void;
  release: () => void;
};

function sameSnooze(a: SnoozeObservation, b: SnoozeObservation): boolean {
  if (a === 'membership-conflict' || b === 'membership-conflict') return a === b;
  return a.snoozedUntil === b.snoozedUntil && (a.snoozedAt ?? null) === (b.snoozedAt ?? null);
}

function mergeSnoozeEvidence(previous: SnoozeEvidence | undefined, observed: SnoozeEvidence): SnoozeEvidence {
  if (previous === undefined) return observed;
  return previous !== 'mixed' && observed !== 'mixed' && sameSnooze(previous, observed)
    ? previous : 'mixed';
}

function observePendingSnoozeWrites(
  deviceId: string,
  sessionId: string,
  observed: SnoozeEvidence,
  source: 'overlap' | 'confirmation',
): boolean {
  const observation = typeof observed === 'string' ? observed : {
    snoozedUntil: observed.snoozedUntil, snoozedAt: observed.snoozedAt,
  };
  let pending = false;
  for (const receipt of snoozeFences) {
    if (!isUnacknowledgedSnooze(receipt, deviceId, sessionId)) continue;
    pending = true;
    receipt.observation = mergeSnoozeEvidence(receipt.observation, observation);
    // Only observations not already applied by a confirmation need failure cleanup.
    if (source === 'overlap') {
      receipt.unconfirmedOnFailure = mergeSnoozeEvidence(receipt.unconfirmedOnFailure, observation);
    }
  }
  return pending;
}

function hasSnoozeConflict(observed: SnoozeEvidence | undefined, expected: SnoozeFields): boolean {
  return observed !== undefined && (observed === 'mixed' || !sameSnooze(observed, expected));
}

function isUnacknowledgedSnooze(receipt: SnoozeFence, deviceId: string, sessionId: string): boolean {
  return receipt.deviceId === deviceId && receipt.sessionId === sessionId &&
    receipt.epoch === detailDeviceEpoch.get(deviceId) && !receipt.writeFinished &&
    (receipt.state === 'pending' || receipt.state === 'conflicted');
}

function hasUnacknowledgedSnooze(deviceId: string, sessionId: string): boolean {
  for (const receipt of snoozeFences) {
    if (isUnacknowledgedSnooze(receipt, deviceId, sessionId)) return true;
  }
  return false;
}

function forgetSnoozeFence(receipt: SnoozeFence): void {
  if (!receipt.writeFinished || receipt.state === 'reconciling') return;
  for (const snapshot of pendingSnoozeSnapshots) {
    if (snapshot.fences.get(receipt.sessionId) === receipt) return;
  }
  snoozeFences.delete(receipt);
}

function protectSnoozeInOlderSnapshots(deviceId: string, sessionId: string, receipt?: SnoozeFence): void {
  for (const snapshot of pendingSnoozeSnapshots) {
    if (snapshot.deviceId !== deviceId) continue;
    if (receipt) snoozeFences.add(receipt);
    const previous = snapshot.fences.get(sessionId);
    snapshot.fences.set(sessionId, receipt);
    if (previous && previous !== receipt) forgetSnoozeFence(previous);
  }
}

function invalidateSessionDetailRead(deviceId: string, sessionId: string): void {
  const detailKey = `${deviceId}\u0000${sessionId}`;
  const epoch = detailPatchEpoch.get(detailKey);
  if (epoch !== undefined) detailPatchEpoch.set(detailKey, epoch + 1);
}

function updateSnoozeReceipts(
  deviceId: string,
  observed: (sessionId: string) => boolean,
  { before, snoozePush = false }: { before?: SnoozeFence; snoozePush?: boolean } = {},
): void {
  let afterWrite = false;
  for (const receipt of snoozeFences) {
    if (receipt === before) {
      afterWrite = true;
      continue;
    }
    if (afterWrite && receipt.source === 'write') continue;
    if (receipt.deviceId === deviceId && receipt.epoch === detailDeviceEpoch.get(deviceId) &&
      receipt.state !== 'superseded' && observed(receipt.sessionId)) {
      // A snooze-only push may describe an earlier write. A push received
      // during conflict resolution wins over that already-started read.
      receipt.state = snoozePush && (receipt.state === 'pending' || receipt.state === 'conflicted')
        ? 'conflicted' : 'superseded';
    }
  }
}

function isCurrentSnoozeFence(fence: SnoozeFence): boolean {
  return fence.state !== 'superseded' && snoozeFences.has(fence) &&
    detailDeviceEpoch.get(fence.deviceId) === fence.epoch;
}

async function reconcileSnooze(fence: SnoozeFence): Promise<void> {
  if (!isCurrentSnoozeFence(fence) || fence.state !== 'ready') return;
  // Neither dispatch order nor arrival order can date an overlapping observation.
  const { deviceId, sessionId } = fence;
  fence.state = 'reconciling';
  // This read takes over failure cleanup for observations already seen, but
  // cannot stand in for a read after a still-pending write succeeds.
  for (const receipt of snoozeFences) {
    if (receipt === fence || receipt.deviceId !== deviceId || receipt.sessionId !== sessionId) continue;
    if (receipt.state === 'reconciling') receipt.state = 'superseded';
    else if (isUnacknowledgedSnooze(receipt, deviceId, sessionId)) receipt.unconfirmedOnFailure = undefined;
  }
  const channel = 'local-db:sessions:get';
  try {
    let detail: Session | undefined;
    let missing = false;
    try {
      detail = await window.electronAPI.deviceLink.invoke(deviceId, channel, [sessionId]) as Session;
    } catch (error) {
      missing = extractIpcError(error)?.code === 'NOT_FOUND' && !extractRemoteOptionalReadMiss(error, channel);
      if (!missing) return; // Keep the displayed state until ordinary sync.
    }
    if (!isCurrentSnoozeFence(fence)) return;
    const current = shards.get(deviceId)?.sessions.find((row) => row.id === sessionId);
    if (!current || (!missing && detail?.id !== sessionId)) return;
    if (missing || detail?.status === 'deleted') {
      actions.applyPatch(deviceId, sessionId, { status: 'deleted' }, 'snapshot');
      removeRemoteSessionActivityEntry(sessionId, deviceId);
    } else if (detail && (detail.status === 'active' || detail.status === 'archived')) {
      const snooze = detail.snoozedUntil === undefined ? {} : {
        snoozedUntil: detail.snoozedUntil, snoozedAt: detail.snoozedAt ?? null,
      };
      if (detail.status !== current.status) {
        actions.applyPatch(deviceId, sessionId, { status: detail.status, archivedAt: detail.archivedAt, ...snooze }, 'snapshot');
        if (detail.status === 'archived') removeRemoteSessionActivityEntry(sessionId, deviceId);
      } else if (detail.snoozedUntil !== undefined) {
        observePendingSnoozeWrites(deviceId, sessionId, detail, 'confirmation');
        if (!sameSnooze(current, detail)) {
          protectSnoozeInOlderSnapshots(deviceId, sessionId);
          actions.applyPatch(deviceId, sessionId, snooze, 'snooze-receipt');
        }
      }
    }
  } finally {
    if (fence.state === 'reconciling') fence.state = 'settled';
    forgetSnoozeFence(fence);
  }
}

/**
 * snapshot epoch(per-device):防「旧 snapshot 覆盖新 snapshot」。listing tier 发起一次
 * 全量拉取前 `nextSnapshotEpoch(deviceId)`,await 回来后只有 `isLatestSnapshotEpoch` 仍成立
 * 才 setDeviceSessions —— 两次重拉乱序 resolve 时,旧的那次结果被丢弃。
 *
 * **单调不复用(ABA 防护)**:每设备 epoch 只增不减、失效时**自增**而非 delete/clear-to-0。
 * 若移除/断连时把 epoch 删掉(归零),下次 bootstrap 又从 1 开始 —— 断连前在途的 epoch=1 响应会与
 * reconnect 后新一轮的 epoch=1 撞值,旧响应通过 isLatestSnapshotEpoch 盖回新 snapshot(ABA)。
 * 故 mark disconnected / remove / clear 都用自增(条目保留,仅随 distinct 设备数增长,可忽略)。
 */
const snapshotEpoch = new Map<string, number>();
// Lifecycle revisions are shared by detail reads and queued refreshes. Snapshot
// epochs alone cannot cancel a rerun that has not acquired its next epoch yet.
const detailDeviceEpoch = new Map<string, number>();
const detailPatchEpoch = new Map<string, number>();
// Origin/connection restamps retain content identity. Authoritative snapshots
// and route/content patches produce a new identity, even when values are equal.
const sessionContentOrigins = new WeakMap<Session, Session>();
// Activity and list presentation pushes do not establish a newer model route.
const activityFields = ['totalMoney', 'totalCostUsd', 'totalTokenUsage', 'lastTurnEndedAt',
  'preview', 'title', 'userSendAt', 'lastActivityAt', 'updatedAt'] as const;
const activityFieldNames: ReadonlySet<string> = new Set(activityFields);
type ActivityField = typeof activityFields[number];
// Per-field markers distinguish pushes after a GET began, even equal-value pushes.
const sessionActivityChanges = new WeakMap<Session, Partial<Record<ActivityField, object>>>();

function preserveSessionContent(previous: Session, next: Session): Session {
  sessionContentOrigins.set(next, sessionContentOrigin(previous)!);
  const changes = sessionActivityChanges.get(previous);
  if (changes) sessionActivityChanges.set(next, changes);
  return next;
}

function sessionContentOrigin(session: Session | undefined): Session | undefined {
  return session && (sessionContentOrigins.get(session) ?? session);
}

function snapshotEpochKey(deviceId: string, status: RemoteSessionStatus): string {
  return `${deviceId}\u0000${status}`;
}

function invalidateDeviceSnapshotEpochs(deviceId: string): void {
  pendingScheduleIndexTimings.delete(deviceId);
  if (detailDeviceEpoch.has(deviceId)) {
    detailDeviceEpoch.set(deviceId, detailDeviceEpoch.get(deviceId)! + 1);
  }
  for (const status of ['active', 'archived'] as const) {
    const key = snapshotEpochKey(deviceId, status);
    snapshotEpoch.set(key, (snapshotEpoch.get(key) ?? 0) + 1);
  }
}

/** Includes reads/loading that have not produced a shard yet. */
function knownDeviceIds(): Set<string> {
  return new Set([
    ...shards.keys(), ...detailDeviceEpoch.keys(),
    ...[...snapshotEpoch.keys()].map((key) => key.slice(0, key.indexOf('\u0000'))),
    ...bootstrapLoadingDeviceIds, ...bootstrapFailedDeviceIds,
    ...archivedLoadingDeviceIds, ...archivedFailedDeviceIds,
    ...explicitlyRemovedDevices,
    ...sessionDeviceIndex.values(), ...[...pendingStatuses.values()].map((entry) => entry.token.deviceId),
  ]);
}

/**
 * 重拉实现注入点:listing tier(useDeviceLinkRemoteProjects)挂载时注册一个「(防抖)重拉该
 * 设备会话列表」的实现,卸载时清。`requestRemoteReseed` 供 push 消费侧(makerChatStore 的
 * sessions:created 路由、applyPatch 的 unarchive 兜底)调用,不直接依赖 hook。
 */
let reseedImpl: ((deviceId: string, status: RemoteSessionStatus) => void) | null = null;
/**
 * 首次 sessions bootstrap 的显式重试实现。与普通 reseed 分开：普通 reseed 只做一次
 * merge snapshot；用户点击「重新读取任务」必须重新 subscribe，并让失败设备重新进入
 * bootstrap loading，完整语义由 listing tier 的 subscribeAndBootstrap 承担。
 */
let bootstrapRetryImpl: ((deviceId: string) => void) | null = null;

/** 扁平合并快照(缓存引用,变化时才换新)。 */
let mergedSnapshot: Session[] = [];
/** UI 订阅使用的稳定投影；协议与传输层仍可读取 mergedSnapshot 原始镜像。 */
let visibleMergedSnapshot: Session[] = [];
/** sessionId → deviceId 注册表(随分片变化重建)。 */
const sessionDeviceIndex = new Map<string, string>();
/** sessionId → 投影后标题(含标题预览),随 recompute 重建;供消息来源标签 O(1) 查询。 */
const sessionTitleIndex = new Map<string, string>();
/**
 * 「归属已确定、但快照还没到」的 origin 钉子:sessionId → deviceId。
 *
 * 远程新建会话时,被控端 `maker:create-session` 一返回 id,那条会话就**确实存在**了;但把它带
 * 进镜像的 `sessions:list` 回流可能失败(链路刚断 / 对端 DB 未就绪 / 被更新的一次 refresh 取代)。
 * 那个窗口里 sessionDeviceIndex 没有这条,`getSessionDeviceId` 返回 undefined —— 传输层据此把
 * 一个**远程**会话的操作发给本机 maker:首条消息、setGoal、流订阅全落错边(#807 review P1)。
 *
 * 创建成功或打开带设备归属的链接后立刻把目标钉进来。recompute 时钉子优先于其它设备
 * 的同 id 分片(复制的任务可能保留 id)。钉子只选择 origin 与标题,不伪造会话行 —— 会话进列表仍等
 * 权威快照。
 *
 * 不主动清理(含 clear / removeDevice):与 stickySessionOrigin 同一论证 —— 归属是单向的
 * (会话不会从远程变回本机,本机会话永远不会进这张表),单次 app 运行内新建会话数量有限。
 * 设备真被解除配对后,钉子只会让操作走隧道并明确报错,而不是静默落到本机执行 —— 后者严重得多。
 */
const pinnedOrigins = new Map<string, string>();
/**
 * 经 removeDevice() 明确移出镜像的设备集合(访问撤销 / 关被控 / 停用控制 / 权威列表删除 / 共享结束)。
 * 与整库 clear() 区分:整库重置(如渲染层重挂 / HMR / 停服竞态)不会写入这里,避免会话视图误报
 * 「远程设备已结束本次远程连接」。设备重新进入分片 / 缓存 / origin 时清除标记。
 */
const explicitlyRemovedDevices = new Set<string>();

const EMPTY: Session[] = [];

/** 单台被控设备在「机器切换栏」里的摘要(deviceId + 友好名 + 会话数)。 */
export interface RemoteDeviceSummary {
  deviceId: string;
  deviceName: string;
  sessionCount: number;
  /** true = 当前在线可控;false = 仅保留最近一次会话快照,用于断线时稳定侧边栏。 */
  connected: boolean;
}

/** 设备列表快照(缓存引用,内容不变时不换引用 → 满足 useSyncExternalStore getSnapshot 引用稳定性)。 */
let deviceListSnapshot: RemoteDeviceSummary[] = [];
const EMPTY_DEVICES: RemoteDeviceSummary[] = [];
/** 已成功拿到 archived 权威列表的设备（空列表也算）；供 UI 判断 active 前置状态是否仍相关。 */
let archivedLoadedDeviceIds: ReadonlySet<string> = new Set();

/** 设备列表结构相等(顺序敏感):用于 deviceListSnapshot 引用稳定性判定。 */
function sameDeviceList(a: RemoteDeviceSummary[], b: RemoteDeviceSummary[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].deviceId !== b[i].deviceId ||
      a[i].deviceName !== b[i].deviceName ||
      a[i].sessionCount !== b[i].sessionCount ||
      a[i].connected !== b[i].connected
    ) {
      return false;
    }
  }
  return true;
}

function recomputeArchivedLoadedDeviceIds(): void {
  const next = new Set<string>();
  for (const shard of shards.values()) {
    if (shard.loadedStatuses.has('archived')) next.add(shard.deviceId);
  }
  if (
    next.size === archivedLoadedDeviceIds.size &&
    [...next].every((deviceId) => archivedLoadedDeviceIds.has(deviceId))
  ) {
    return;
  }
  archivedLoadedDeviceIds = next;
}

/**
 * 被控端建会话时的默认标题;权威标题仍等于它 = 还没起过名。
 *
 * 复用跨端共享常量:这串要与**被控端**(可能是另一个版本的客户端)写进 DB 的默认值
 * 逐字一致,不能本地化、也不能与 main 侧各写一份。
 */
const DEFAULT_REMOTE_SESSION_TITLE = DEFAULT_DRAFT_SESSION_TITLE;
/**
 * fork 会话的占位标题前缀("[Fork] …" / "[Fork·已剥离] …",非 i18n 串)。
 * 与被控端 `localDb/ipc/sessions.ts` 的 FORK_PLACEHOLDER_TITLE_PREFIX 同源;两边
 * 同样要求带 parentSessionId,免得用户手动改名成 "[Fork] ..." 的普通会话被误判。
 */
const FORK_PLACEHOLDER_TITLE_PREFIX = '[Fork';

/**
 * 已落地成权威标题的**系统合成占位**(sessionId → 标题串)。
 *
 * 纯附件的首条消息会让被控端把标题写成文件名 /「图片」这类合成占位。用户随后打下
 * 第一句话时被控端会改名,控制端本该同样即时预览 —— 但那时权威标题已经不是
 * "New Maker",只看默认占位的话预览会被一律拒掉,即时性恰好在这条恢复路径上缺席
 * (review P1)。这里记住"这串是系统合成的占位",让它和默认标题同等看待。
 *
 * **归属来自登记时的 isUserText,不靠字符串相等推断**:被控端对合成占位不调标题
 * 模型,写下的就是占位;而用户文字的占位可能因模型无结果而**就地定稿**,那是一个
 * 终态标题,绝不能记成系统占位 —— 否则之后每条消息的预览都能盖着它不放,而权威
 * 侧再也不会发新 patch 来纠正(review P1)。
 */
const landedSystemTitles = new Map<string, string>();

/**
 * 已登记但尚未被权威标题确认的**合成**预览(sessionId 集合)。
 *
 * 只有它里面的会话,其权威标题被**逐字确认**时才记成系统占位。
 *
 * 为什么坚持逐字、不肯认「下一个非默认标题」:那样会把恰好在这个窗口里到达的
 * **用户手动改名**也当成合成占位登记进来,之后预览就能长期顶掉用户自己起的名字,
 * 而被控端正确地拒绝给手动命名的会话改名、不会有 patch 来纠正(review P1)。
 * user rename wins 优先于预览的即时性。
 *
 * 代价(已知且刻意接受):两端 UI 语言不同、且首条消息拿不到任何文件名(粘贴截图
 * 之类只能回落到「图片」/「文件」这类 i18n 串)时,两端算出的占位不逐字相等,归属
 * 登记不上 —— 表现为那条会话的后续首句话没有即时预览,仍会经隧道往返正常改名。
 * 少一次即时性,好过顶掉用户的名字。文件名 / mention 名 / 被引用会话标题都不是
 * i18n 串,两端必然一致,常见路径不受影响。
 */
const synthesizedPreviewSessions = new Set<string>();

/**
 * 「发送瞬间的标题预览」——控制端本地叠加层,**不写进分片**。
 *
 * 远程会话的权威标题由被控端写、经 `sessions:patched` 回流,中间隔一次隧道往返,
 * 这段时间侧边栏会停在 "New Maker"。控制端在发送瞬间就能用同一套推导算出与被控端
 * 一致的占位串,先在**投影层**顶上,让改名即时可见。
 *
 * 为什么这不破坏「分片 = 纯镜像、不做乐观覆盖」原则:
 *  - 分片里的 session 行一个字节都没被改写,预览只作用于 recompute 的投影;
 *  - 仅在权威标题仍是**系统占位**时生效 —— 被控端写下真正的标题(智能标题或用户
 *    改名)一旦到达就自动让位并回收条目,不需要显式失效逻辑;snapshot /
 *    anti-entropy 重建同理。
 *
 * 边界:消息若最终没送达,被控端不会起名,预览会一直顶着(展示的是用户自己刚发的
 * 内容,不误导);重启后预览不存在,回落到权威标题。
 */
const pendingTitlePreview = new Map<string, string>();

/** 该标题是否仍属"系统占位"(可被预览顶替)。 */
function isSystemOwnedTitle(session: Pick<Session, 'id' | 'title' | 'parentSessionId'>): boolean {
  if (session.title === DEFAULT_REMOTE_SESSION_TITLE) return true;
  if (session.parentSessionId && session.title.startsWith(FORK_PLACEHOLDER_TITLE_PREFIX))
    return true;
  return landedSystemTitles.get(session.id) === session.title;
}

/** 会话彻底离场(删除 / 归档 / 设备移除 / 整体清空)时回收叠加层三张表。 */
function dropTitleOverlay(sessionId: string): void {
  pendingTitlePreview.delete(sessionId);
  landedSystemTitles.delete(sessionId);
  synthesizedPreviewSessions.delete(sessionId);
}

/** 应用标题预览:权威标题不再是系统占位时让位并回收。 */
function withPendingTitle(session: Session): Session {
  const preview = pendingTitlePreview.get(session.id);
  if (!preview) return session;

  if (session.title === preview) {
    // 权威标题与本端预览逐字相同 → 确实是被控端对这条预览的回应(不可能是用户
    // 手动改名"恰好"改成同一串;真撞上了也只是把它当占位,与本机路径同一取舍)。
    if (synthesizedPreviewSessions.has(session.id)) {
      // 合成占位:被控端之后还要把它换掉,记下归属,用户打下第一句话时还能顶替。
      synthesizedPreviewSessions.delete(session.id);
      pendingTitlePreview.delete(session.id);
      landedSystemTitles.set(session.id, session.title);
      return session;
    }
    // 用户文字的预览落地 → 整个叠加层作废。**不**记系统占位:被控端的智能标题
    // 可能就此定稿,那是终态,不能让后续预览一直盖着它。更早那条合成占位的归属也
    // 一并清掉 —— 留着的话用户日后手动把标题改回那个串会被误判成系统占位。
    dropTitleOverlay(session.id);
    return session;
  }
  if (!isSystemOwnedTitle(session)) {
    dropTitleOverlay(session.id);
    return session;
  }
  return { ...session, title: preview };
}

/**
 * 「首条已发出」叠加层 —— 与标题预览同一性质的投影层覆盖,**不写分片**。
 *
 * 远程建会话到被控端收下首条之间,权威行的 userSendAt 仍是 null。这段时间里任何一次列表
 * 回流(建会话后的 refresh / sessions:created 重拉)都会把临时行带的 userSendAt 冲掉,
 * projectGrouping 随即按「未发送 + 0 条消息」把它挪进项目外的草稿区,首条落地后再跳回项目。
 *
 * 发送瞬间登记;投影时只在权威 userSendAt 仍为空时补上,被控端写下真实值即让位并回收。
 * 首条最终没交出去时由发送方撤回,空会话照实回到草稿区。重启后叠加层不存在,以权威值为准。
 */
const pendingFirstSendAt = new Map<string, string>();

function withPendingFirstSend(session: Session): Session {
  const sentAt = pendingFirstSendAt.get(session.id);
  if (!sentAt) return session;
  if (session.userSendAt != null) {
    pendingFirstSendAt.delete(session.id);
    return session;
  }
  return { ...session, userSendAt: sentAt };
}

/** 会话离场(删除 / 归档 / 快照里消失 / 设备移除)时回收全部投影叠加层。 */
function dropSessionOverlays(sessionId: string): void {
  dropTitleOverlay(sessionId);
  pendingFirstSendAt.delete(sessionId);
}

/**
 * 一次远程归档 / 恢复的乐观状态迁移凭据(按对象身份比较,调用方只透传)。
 * 同一任务以最后一次 begin 为准,被取代的旧凭据 complete / rollback 一律 no-op。
 */
export interface RemotePendingStatusToken {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly status: RemoteSessionStatus;
}

interface PendingStatusEntry {
  token: RemotePendingStatusToken;
  archivedAt: string | null;
  /**
   * 写库成功那一刻两个状态桶的 snapshot epoch;null = 写库仍在途。
   * 只有 epoch 大于栅栏的列表(写库确认之后才发出的 sessions:list)落地,才算权威确认。
   */
  fence: Record<RemoteSessionStatus, number> | null;
  /** 已容忍过一份内容对不上的写库后列表(可能是被控端合并进写库前查询的旧结果)。 */
  toleratedMismatch: boolean;
}

/**
 * 「状态迁移中」叠加层 —— 远程任务归档 / 恢复的乐观投影,与标题预览同一性质,**不写分片**。
 *
 * 远程归档要等 patch-meta 往返 + 被控端 `sessions:patched` 回流,行才会离开 active 桶;
 * 本机任务早已靠 sessionsStore 的状态事务即时迁移。这里在投影层先把 status 顶成目标值,
 * 行当帧换桶;分片里的权威行一个字节不动。
 *
 * 生命周期:
 *  - begin:登记叠加层(同一任务后来者覆盖先来者);
 *  - rollback:写库失败 / 用户取消 → 撤掉,行照权威数据回到原位;
 *  - complete:写库成功 → 用被控端返回的行就地 applyPatch(不等 push 回流),叠加层
 *    **继续保留**到写库确认后才发出的列表(epoch 栅栏)落地为止。写库前已在途的列表
 *    (含 10s 周期对账)被栅栏挡住;写库后的列表还可能被被控端并进写库前的查询、带着
 *    旧值回来 —— 内容(行在目标桶 / 不在另一桶)对不上的**第一份**容忍一次,之后的
 *    写库后列表无论内容一律让位:被控端状态写不推进 updatedAt,分不清「合并的旧结果」
 *    和「另一控制端随后又改了」,只容忍一次才不会把后者永远顶住。
 *    不让在途列表 superseded,是为了不连带打断 bootstrap / 归档桶按需读取的收尾。
 *  - 状态 push 同样分不清迟到的旧推送和之后的新改动,一律不撤叠加层,交给上面的列表
 *    判定;只有 status=deleted、设备移除、整体清空立即回收。
 */
const pendingStatuses = new Map<string, PendingStatusEntry>();

function withPendingStatus(session: Session, deviceId: string): Session {
  const entry = pendingStatuses.get(session.id);
  if (!entry || entry.token.deviceId !== deviceId) return session;
  const { status } = entry.token;
  // 归档一并 unpin(与被控端写库、本机 sessionsStore 乐观补丁同口径)。
  const unpin = status === 'archived' && session.pinnedAt != null;
  const nextArchivedAt = status === 'archived'
    ? (session.status === 'archived' && session.archivedAt ? session.archivedAt : entry.archivedAt)
    : null;
  const archiveChanged = (session.archivedAt ?? null) !== nextArchivedAt;
  if (session.status === status && !unpin && !archiveChanged) return session;
  return { ...session, status, ...(unpin ? { pinnedAt: null } : {}), archivedAt: nextArchivedAt };
}

/**
 * 该设备该状态桶的列表落地时,撤掉被它确认过的叠加层:必须是写库后才发出的列表(epoch
 * 越过栅栏);内容与写库结果对不上的第一份容忍一次(见 {@link pendingStatuses})。
 */
function settlePendingStatuses(
  deviceId: string,
  status: RemoteSessionStatus,
  incoming: readonly Session[],
): boolean {
  if (pendingStatuses.size === 0) return false;
  const epoch = snapshotEpoch.get(snapshotEpochKey(deviceId, status)) ?? 0;
  let settled = false;
  for (const [sessionId, entry] of pendingStatuses) {
    if (entry.token.deviceId !== deviceId || !entry.fence || epoch <= entry.fence[status]) continue;
    const listed = incoming.some((session) => session.id === sessionId);
    if (listed !== (status === entry.token.status) && !entry.toleratedMismatch) {
      entry.toleratedMismatch = true;
      continue;
    }
    pendingStatuses.delete(sessionId);
    settled = true;
  }
  return settled;
}

function isVisibleSession(session: Session): boolean {
  return !isCindyMakeSource(session.source);
}

/** 重算扁平快照 + origin 注册表,然后通知订阅者。所有 mutation 走这里。 */
function recompute(): void {
  const previousMerged = mergedSnapshot;
  recomputeScheduleIndex();
  sessionDeviceIndex.clear();
  sessionTitleIndex.clear();
  // 先铺 origin 钉子:分片还没到的新建远程会话也必须能被判定为远程(见 pinnedOrigins)。
  // 其它设备的同 id 分片不能覆盖显式指定的 origin。
  for (const [sessionId, deviceId] of pinnedOrigins) sessionDeviceIndex.set(sessionId, deviceId);
  if (shards.size === 0) {
    mergedSnapshot = EMPTY;
  } else {
    const flat: Session[] = [];
    for (const shard of shards.values()) {
      for (const s of shard.sessions) {
        const projected = projectSessionWithOfflineInboxIntent(
          withPendingStatus(
            withPendingFirstSend(withPendingTitle(s)),
            shard.deviceId,
          ),
          getOfflineInboxIntent(shard.deviceId, s.id),
        );
        flat.push(projected);
        const pinnedDeviceId = pinnedOrigins.get(s.id);
        if (!pinnedDeviceId || pinnedDeviceId === shard.deviceId) {
          sessionDeviceIndex.set(s.id, shard.deviceId);
          if (projected.title) sessionTitleIndex.set(s.id, projected.title);
        }
      }
    }
    mergedSnapshot = flat;
  }
  const nextVisible = CINDY_MAKE_ENABLED
    ? [...mergedSnapshot]
    : mergedSnapshot.filter(isVisibleSession);
  // Share only the UI projection. Authoritative rows must keep their new content
  // identities so captureSessionRead still rejects details predating a snapshot.
  // The previous visible rows align with the previous filtered projection,
  // followed by any creation previews. A projection reused by reference was
  // already compared with its visible row. Compare full JSON for new references.
  for (const preview of creationPreviews.values()) {
    if (!nextVisible.some(row => row.id === preview.row.id && row.deviceLinkDeviceId === preview.row.deviceLinkDeviceId)) {
      nextVisible.push(preview.row);
      sessionTitleIndex.set(preview.row.id, preview.row.title);
    }
  }
  const previousProjection = CINDY_MAKE_ENABLED
    ? previousMerged
    : previousMerged.filter(isVisibleSession);
  const previousVisibleIndexes = new Map<Session['deviceLinkDeviceId'], Map<string, number>>();
  visibleMergedSnapshot.forEach((visible, index) => {
    let indexes = previousVisibleIndexes.get(visible.deviceLinkDeviceId);
    if (!indexes) {
      indexes = new Map();
      previousVisibleIndexes.set(visible.deviceLinkDeviceId, indexes);
    }
    indexes.set(visible.id, index);
  });
  const sharedVisible = nextVisible.map((session) => {
    const index = previousVisibleIndexes.get(session.deviceLinkDeviceId)?.get(session.id);
    if (index === undefined) return session;
    const previous = visibleMergedSnapshot[index];
    return previous === session || previousProjection[index] === session ||
      JSON.stringify(previous) === JSON.stringify(session)
      ? previous
      : session;
  });
  if (
    visibleMergedSnapshot.length !== sharedVisible.length ||
    visibleMergedSnapshot.some((session, index) => session !== sharedVisible[index])
  ) {
    visibleMergedSnapshot = sharedVisible;
  }
  // 设备列表快照:按 deviceName(再 deviceId 兜底)稳定排序,避免 Map 插入序在设备增删时
  // 抖动导致切换栏 chip 乱跳;内容不变时保持旧引用(防 useRemoteDevices 无谓重渲染)。
  if (shards.size === 0) {
    if (deviceListSnapshot.length !== 0) deviceListSnapshot = EMPTY_DEVICES;
  } else {
    const nextDevices: RemoteDeviceSummary[] = [...shards.values()]
      .map((shard) => ({
        deviceId: shard.deviceId,
        deviceName: shard.deviceName,
        sessionCount: shard.sessions.length,
        connected: shard.connectionStatus === 'connected',
      }))
      .sort(
        (a, b) => a.deviceName.localeCompare(b.deviceName) || a.deviceId.localeCompare(b.deviceId),
      );
    if (!sameDeviceList(deviceListSnapshot, nextDevices)) deviceListSnapshot = nextDevices;
  }
  recomputeArchivedLoadedDeviceIds();
  subs.forEach((fn) => fn());
}

subscribeOfflineInboxIntents(() => {
  if (shards.size > 0) recompute();
});

/** 更新某个状态桶的读取态但不通知；调用方与其它 mutation 合并成一次通知。 */
function setSessionStatusLoading(
  deviceId: string,
  status: RemoteSessionStatus,
  loading: boolean,
): boolean {
  const source = status === 'active' ? bootstrapLoadingDeviceIds : archivedLoadingDeviceIds;
  const had = source.has(deviceId);
  if (had === loading) return false;
  const next = new Set(source);
  if (loading) next.add(deviceId);
  else next.delete(deviceId);
  if (status === 'active') bootstrapLoadingDeviceIds = next;
  else archivedLoadingDeviceIds = next;
  return true;
}

/** 更新某个状态桶的失败态但不通知；调用方与其它 mutation 合并成一次通知。 */
function setSessionStatusFailed(
  deviceId: string,
  status: RemoteSessionStatus,
  failed: boolean,
): boolean {
  const source = status === 'active' ? bootstrapFailedDeviceIds : archivedFailedDeviceIds;
  const had = source.has(deviceId);
  if (had === failed) return false;
  const next = new Set(source);
  if (failed) next.add(deviceId);
  else next.delete(deviceId);
  if (status === 'active') bootstrapFailedDeviceIds = next;
  else archivedFailedDeviceIds = next;
  return true;
}

/** 更新 bootstrap 状态但不通知；调用方与其它 mutation 合并成一次通知。 */
function setBootstrapState(deviceId: string, state: 'idle' | 'loading' | 'failed'): boolean {
  const wasLoading = bootstrapLoadingDeviceIds.has(deviceId);
  const wasFailed = bootstrapFailedDeviceIds.has(deviceId);
  const loading = state === 'loading';
  const failed = state === 'failed';
  if (wasLoading === loading && wasFailed === failed) return false;

  if (wasLoading !== loading) setSessionStatusLoading(deviceId, 'active', loading);
  if (wasFailed !== failed) setSessionStatusFailed(deviceId, 'active', failed);
  return true;
}

/** 给一条远端会话打上 device-link origin 标记(供 groupSessions + 传输层识别)。 */
function stamp(
  session: Session,
  deviceId: string,
  deviceName: string,
  connectionStatus: DeviceLinkConnectionStatus,
): Session {
  const stamped: Session = {
    ...session,
    deviceLinkDeviceId: deviceId,
    deviceLinkDeviceName: deviceName,
    deviceLinkConnectionStatus: connectionStatus,
  };
  return preserveSessionContent(session, stamped);
}

type UnreachableStatus = Exclude<DeviceLinkConnectionStatus, 'connected'>;

/**
 * 「失联」只能往更不确定的方向走:connected → connecting → disconnected。
 * disconnected 是确认过的离线,不因 relay 重连升回 connecting;同态不重打。
 */
function skipUnreachableTransition(current: DeviceLinkConnectionStatus, target: UnreachableStatus): boolean {
  return current === target || (target === 'connecting' && current === 'disconnected');
}

/**
 * 标记某台设备暂不可达(target = disconnected / connecting),保留最近一次会话快照。
 * 两种目标态共享同一套失效:快照代次作废、loading / failed 清零、archived「曾加载过」撤销——
 * link 断了之后在途读取都不可信,与画成哪种图标无关。
 */
function markDeviceUnreachable(deviceId: string, target: UnreachableStatus): void {
  invalidateDeviceSnapshotEpochs(deviceId);
  const bootstrapStateCleared = setBootstrapState(deviceId, 'idle');
  const archivedLoadingCleared = setSessionStatusLoading(deviceId, 'archived', false);
  const archivedFailureCleared = setSessionStatusFailed(deviceId, 'archived', false);
  const shard = shards.get(deviceId);
  // 旧 archived 行可继续作断线缓存，但断线期间的 push 不会补播；重连后必须重新拉取，
  // 不能让「曾加载过」永久挡住按需校准。
  const archivedLoadedCleared = shard?.loadedStatuses.delete('archived') ?? false;
  if (!shard || skipUnreachableTransition(shard.connectionStatus, target)) {
    if (archivedLoadedCleared) recomputeArchivedLoadedDeviceIds();
    if (
      bootstrapStateCleared ||
      archivedLoadingCleared ||
      archivedFailureCleared ||
      archivedLoadedCleared
    ) {
      subs.forEach((fn) => fn());
    }
    return;
  }
  shard.connectionStatus = target;
  shard.sessions = shard.sessions.map((s) => ({
    ...s,
    deviceLinkConnectionStatus: target,
  }));
  recompute();
}

/** 全部已缓存远程设备一起标为 target(见 markDeviceUnreachable),不清空侧边栏会话快照。 */
function markAllUnreachable(target: UnreachableStatus, matchesDevice?: (deviceId: string) => boolean): void {
  if (matchesDevice) {
    for (const deviceId of knownDeviceIds()) {
      if (matchesDevice(deviceId)) markDeviceUnreachable(deviceId, target);
    }
    return;
  }
  pendingScheduleIndexTimings.clear();
  for (const [k, v] of snapshotEpoch) snapshotEpoch.set(k, v + 1);
  for (const [k, v] of detailDeviceEpoch) detailDeviceEpoch.set(k, v + 1);
  const bootstrapStateChanged =
    bootstrapLoadingDeviceIds.size > 0 ||
    archivedLoadingDeviceIds.size > 0 ||
    bootstrapFailedDeviceIds.size > 0 ||
    archivedFailedDeviceIds.size > 0;
  if (bootstrapLoadingDeviceIds.size > 0) bootstrapLoadingDeviceIds = new Set();
  if (archivedLoadingDeviceIds.size > 0) archivedLoadingDeviceIds = new Set();
  if (bootstrapFailedDeviceIds.size > 0) bootstrapFailedDeviceIds = new Set();
  if (archivedFailedDeviceIds.size > 0) archivedFailedDeviceIds = new Set();
  let shardChanged = false;
  let archivedLoadedChanged = false;
  for (const shard of shards.values()) {
    for (const status of ['active', 'archived'] as const) {
      const key = snapshotEpochKey(shard.deviceId, status);
      if (!snapshotEpoch.has(key)) snapshotEpoch.set(key, 1);
    }
    if (shard.loadedStatuses.delete('archived')) archivedLoadedChanged = true;
    if (skipUnreachableTransition(shard.connectionStatus, target)) continue;
    shardChanged = true;
    shard.connectionStatus = target;
    shard.sessions = shard.sessions.map((s) => ({
      ...s,
      deviceLinkConnectionStatus: target,
    }));
  }
  if (shardChanged) recompute();
  else {
    if (archivedLoadedChanged) recomputeArchivedLoadedDeviceIds();
    if (bootstrapStateChanged || archivedLoadedChanged) subs.forEach((fn) => fn());
  }
}

function removeDeviceInternal(deviceId: string, markExplicitlyRemoved: boolean): void {
  // **自增**该设备 epoch(不 delete,见 snapshotEpoch 注释的 ABA):在途 refreshRemoteDeviceSessions
  // 的 epoch 立即失效,且下次 bootstrap 拿到更高 epoch,不会与断连前在途的 epoch 撞值。即使尚未建
  // shard(首拉未完成就被移除)也要 bump,否则在途首拉 await 回来仍能通过 isLatestSnapshotEpoch 加回。
  const explicitRemovalChanged = markExplicitlyRemoved
    ? !explicitlyRemovedDevices.has(deviceId)
    : explicitlyRemovedDevices.has(deviceId);
  if (markExplicitlyRemoved) explicitlyRemovedDevices.add(deviceId);
  else explicitlyRemovedDevices.delete(deviceId);
  let removedPreview = false;
  for (const preview of creationPreviews.values()) {
    if (preview.row.deviceLinkDeviceId !== deviceId) continue;
    dropSessionOverlays(preview.row.id);
    creationPreviews.delete(preview.row.id);
    removedPreview = true;
  }
  invalidateDeviceSnapshotEpochs(deviceId);
  // 标题叠加层随分片一起丢弃:撤销授权 / 关闭控制后该设备的会话已不在视图里,
  // 留着会在下次重新接入时把边界前的旧预览顶回一个仍是系统占位的会话上。
  for (const session of shards.get(deviceId)?.sessions ?? []) {
    dropSessionOverlays(session.id);
  }
  // 状态迁移叠加层按设备回收(行可能已不在分片里);在途写库之后的 complete / rollback 随之 no-op。
  for (const [sessionId, entry] of pendingStatuses) {
    if (entry.token.deviceId === deviceId) pendingStatuses.delete(sessionId);
  }
  const shardDeleted = shards.delete(deviceId);
  const bootstrapStateCleared = setBootstrapState(deviceId, 'idle');
  const archivedLoadingCleared = setSessionStatusLoading(deviceId, 'archived', false);
  const archivedFailureCleared = setSessionStatusFailed(deviceId, 'archived', false);
  if (shardDeleted || removedPreview) recompute();
  else if (
    explicitRemovalChanged ||
    bootstrapStateCleared ||
    archivedLoadingCleared ||
    archivedFailureCleared
  ) {
    subs.forEach((fn) => fn());
  }
}

const actions = {
  setCreationPreview(preview: CreationPreview): void {
    const previous = creationPreviews.get(preview.row.id);
    if (preview.row.deviceLinkDeviceId) explicitlyRemovedDevices.delete(preview.row.deviceLinkDeviceId);
    creationPreviews.set(preview.row.id, preview);
    // Attachment copies and delivery state only change the open task.
    if (previous?.row === preview.row) subs.forEach(fn => fn());
    else recompute();
  },
  getCreationPreview(sessionId?: string): CreationPreview | undefined {
    return sessionId ? creationPreviews.get(sessionId) : undefined;
  },
  clearCreationPreview(sessionId: string): void {
    if (creationPreviews.delete(sessionId)) recompute();
  },
  /** The synchronizer owns initialization; late completion cannot settle a newer run. */
  beginInitialDiscovery(): () => void {
    const generation = ++initialDiscoveryGeneration;
    initialDiscoverySettled = false;
    subs.forEach((fn) => fn());
    return () => {
      if (generation !== initialDiscoveryGeneration || initialDiscoverySettled) return;
      initialDiscoverySettled = true;
      subs.forEach((fn) => fn());
    };
  },

  getInitialDiscoverySettled(): boolean {
    return initialDiscoverySettled;
  },
  setDeviceScheduleBindings(deviceId: string, bindings: readonly ScheduleBinding[]): void {
    const shard = shards.get(deviceId);
    if (!shard) return;
    const next = buildBindingMap(bindings);
    if (JSON.stringify([...(shard.scheduleBindings ?? [])]) === JSON.stringify([...next])) return;
    shard.scheduleBindings = next;
    recomputeScheduleIndex();
    subs.forEach((fn) => fn());
  },
  getSessionScheduleBindings(deviceId: string, sessionId: string): readonly ScheduleBinding[] {
    return shards.get(deviceId)?.scheduleBindings?.get(sessionId) ?? EMPTY_SCHEDULE_BINDINGS;
  },
  beginDeviceScheduleIndexRead(deviceId: string) {
    const timings = new Map<string, number>();
    pendingScheduleIndexTimings.set(deviceId, timings);
    return {
      commit(index: ReadonlyMap<string, AutomationScheduleSessionInfo>) {
        if (pendingScheduleIndexTimings.get(deviceId) !== timings) return false;
        const shard = shards.get(deviceId);
        const next = applyScheduleTimings(index, timings);
        if (shard && JSON.stringify([...(shard.scheduleIndex ?? [])]) !== JSON.stringify([...next])) {
          shard.scheduleIndex = next;
          recomputeScheduleIndex();
          subs.forEach((fn) => fn());
        }
        return true;
      },
      release() {
        if (pendingScheduleIndexTimings.get(deviceId) === timings)
          pendingScheduleIndexTimings.delete(deviceId);
      },
    };
  },
  clearPendingDeviceScheduleTiming(deviceId: string, scheduleId?: string): void {
    const timings = pendingScheduleIndexTimings.get(deviceId);
    if (scheduleId === undefined) timings?.clear();
    else timings?.delete(scheduleId);
  },
  patchDeviceScheduleTiming(
    deviceId: string,
    patch: { scheduleId: string; nextFireAt: number; preRunCheckSucceeded?: boolean },
  ): boolean {
    const shard = shards.get(deviceId);
    if (!shard?.scheduleIndex) return false;
    for (const info of shard.scheduleIndex.values()) {
      if (info.scheduleId === patch.scheduleId && patch.preRunCheckSucceeded && info.hasFailedRun) {
        return false;
      }
    }
    pendingScheduleIndexTimings.get(deviceId)?.set(patch.scheduleId, patch.nextFireAt);
    const next = applyScheduleTimings(shard.scheduleIndex, new Map([[patch.scheduleId, patch.nextFireAt]]));
    if (next !== shard.scheduleIndex) {
      shard.scheduleIndex = next;
      recomputeScheduleIndex();
      subs.forEach((fn) => fn());
    }
    return true;
  },
  getSessionScheduleInfo(sessionId: string, origin?: string | null): AutomationScheduleSessionInfo | undefined {
    const deviceId = origin === undefined ? sessionDeviceIndex.get(sessionId) : origin;
    return deviceId ? shards.get(deviceId)?.scheduleIndex?.get(sessionId) : undefined;
  },
  /**
   * 写入 / 覆盖某台设备的整份会话列表(bootstrap 订阅后拉一次 / reconnect 重拉 / reseed)。
   * rawSessions 是被控端 local-db:sessions:list 原样返回的 Session[],本函数负责打标记。
   * 顺序及完整内容不变时跳过(避免无谓重渲染);epoch 乱序保护在调用方(listing tier)用
   * nextSnapshotEpoch/isLatestSnapshotEpoch 完成,本函数无条件替换。
   */
  setDeviceSessions(
    deviceId: string,
    deviceName: string,
    rawSessions: readonly Session[],
    status: RemoteSessionStatus = 'active',
    complete = true,
    options: { observedIds?: ReadonlySet<string>; snoozeSnapshot?: SnoozeSnapshot } = {},
  ): void {
    const { observedIds, snoozeSnapshot } = options;
    const protectsSnooze = snoozeSnapshot?.protects;
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const connectionStatus: DeviceLinkConnectionStatus = 'connected';
    const existing = shards.get(deviceId);
    // userSendAt 在被控端只会从空变成时间、不会清回空。一次早于首条受理就发出的列表读取
    // 可能晚于 sessions:patched 才落地，整行替换会把已知的发送时间退回空；而首条标记
    // (pendingFirstSendAt)此时已经让位回收，新任务就会按「未发送 + 0 条消息」掉出项目、
    // 等下一次回流才回来。所以列表里为空时沿用已知值。
    const knownUserSendAt = new Map<string, string>();
    const protectedRows = new Map<string, Session>();
    for (const session of existing?.sessions ?? []) {
      if (session.userSendAt != null) knownUserSendAt.set(session.id, session.userSendAt);
      if (protectsSnooze?.(session.id)) protectedRows.set(session.id, session);
    }
    // 状态桶本身是权威筛选条件：跨版本兼容行 / 测试夹具可能缺 status，统一按本次
    // 请求桶补齐；refresh 层已在到达这里之前拒绝混入其它状态的协议损坏响应。
    const stamped: Session[] = [];
    for (const session of rawSessions) {
      const current = protectedRows.get(session.id);
      const changesBucket = current?.status !== status;
      if (current && (!observedIds || observedIds.has(session.id))) {
        // Keep the current bucket until a fresh read confirms the move.
        snoozeSnapshot?.observe(session.id, changesBucket ? 'membership-conflict' : session);
      }
      // An older list cannot resurrect a row or move it back to its old bucket.
      if (changesBucket && protectsSnooze?.(session.id)) continue;
      const userSendAt = session.userSendAt ?? knownUserSendAt.get(session.id) ?? session.userSendAt;
      const snooze = current && { snoozedUntil: current.snoozedUntil, snoozedAt: current.snoozedAt };
      stamped.push(stamp({ ...session, ...snooze, status, userSendAt }, deviceId, deviceName, connectionStatus));
    }
    const loadingStateCleared =
      status === 'active'
        ? setBootstrapState(deviceId, 'idle')
        : setSessionStatusLoading(deviceId, 'archived', false);
    const failedStateCleared =
      status === 'active' ? false : setSessionStatusFailed(deviceId, 'archived', false);
    const statusWasLoaded = existing?.loadedStatuses.has(status) ?? false;
    const completenessChanged = (existing?.completeStatuses.has(status) ?? false) !== complete;
    const completeStatuses = existing?.completeStatuses ?? new Set<RemoteSessionStatus>();
    if (complete) completeStatuses.add(status);
    else completeStatuses.delete(status);
    // 写库确认之后才发出的列表(epoch 越过栅栏)落地 = 状态迁移叠加层的权威确认。
    const pendingStatusSettled = settlePendingStatuses(deviceId, status, stamped);
    const incomingIds = new Set(stamped.map((session) => session.id));
    // A bounded merge carries misses forward; only a complete replacement can
    // supply evidence of absence for an ordinary row in the requested bucket.
    if (snoozeSnapshot && complete && !observedIds) {
      for (const session of protectedRows.values()) {
        if (session.status === status && session.source !== 'bot' && session.source !== 'side-chat' &&
          !incomingIds.has(session.id)) snoozeSnapshot.observe(session.id, 'membership-conflict');
      }
    }
    // Bounded merges carry cached rows forward; only rows received from the host count.
    // Even a structurally identical snapshot supersedes an in-flight receipt.
    updateSnoozeReceipts(deviceId, (id) =>
      (observedIds ?? incomingIds).has(id) && !protectsSnooze?.(id));
    const preserved =
      existing?.sessions
        // The ordinary sessions:list excludes companions and side chats. Absence
        // cannot retire a task loaded through its own resource link.
        // Its own authoritative patch/get still controls status and deletion.
        .filter(
          (session) =>
            !incomingIds.has(session.id) &&
            (session.status !== status || session.source === 'bot' || session.source === 'side-chat' ||
              protectsSnooze?.(session.id)),
        )
        .map((session) =>
          session.deviceLinkDeviceName === deviceName &&
          session.deviceLinkConnectionStatus === connectionStatus
            ? session
            : stamp(session, deviceId, deviceName, connectionStatus),
        ) ?? [];
    const nextSessions =
      status === 'active' ? [...stamped, ...preserved] : [...preserved, ...stamped];
    if (
      existing &&
      existing.connectionStatus === connectionStatus &&
      existing.deviceName === deviceName &&
      // Membership, order, and structural equality without allocating full JSON strings.
      existing.sessions.length === nextSessions.length &&
      existing.sessions.every((session, index) => session.id === nextSessions[index].id) &&
      existing.sessions.every((session, index) =>
        areSessionsStructurallyEqual(session, nextSessions[index]),
      )
    ) {
      if (!statusWasLoaded) {
        existing.loadedStatuses.add(status);
        recomputeArchivedLoadedDeviceIds();
      }
      if (pendingStatusSettled) {
        recompute();
      } else if (completenessChanged || explicitRemovalCleared || loadingStateCleared || failedStateCleared || !statusWasLoaded) {
        subs.forEach((fn) => fn());
      }
      return;
    }
    // 权威快照只替换同状态桶，保留另一状态桶。此前在该桶、这次没回来的会话
    // (patch 丢失期间删除 / 跨桶迁移)就此离场；只有最终不在任一桶时才回收叠加层。
    // mergeDeviceSessions(anti-entropy 半窗口)先把窗口外的会话并回 stamped 才
    // 调到这里,不会被误判成离场。
    if (existing) {
      const kept = new Set(nextSessions.map((session) => session.id));
      for (const session of existing.sessions) {
        if (kept.has(session.id)) continue;
        updateSnoozeReceipts(deviceId, (id) => id === session.id);
        if (!creationPreviews.has(session.id)) dropSessionOverlays(session.id);
      }
    }
    const loadedStatuses = new Set(existing?.loadedStatuses ?? []);
    loadedStatuses.add(status);
    shards.set(deviceId, {
      deviceId,
      deviceName,
      connectionStatus,
      sessions: nextSessions,
      scheduleIndex: existing?.scheduleIndex,
      scheduleBindings: existing?.scheduleBindings,
      loadedStatuses,
      completeStatuses,
    });
    recompute();
  },

  /**
   * 冷启动:用本地冷缓存的列表快照种入分片,让侧边栏在 bootstrap 往返之前就有内容。
   *
   * 三条硬约束(见文件头「冷启动首屏借冷缓存」):
   *  - 只种**尚无分片**的设备:任何权威数据(snapshot / patch)都优先,缓存绝不覆盖它。
   *  - 一律标 **connecting**:缓存不是 live 设备,标 connected 会画出假在线,
   *    也会让「新建对话」这类以连接态为准的判定误放行;但也不标 disconnected ——
   *    冷启动的头几秒设备大多其实在线,画成离线再翻回来就是用户看到的「先离线再在线」。
   *    connecting 对写路径与 disconnected 等价(remoteSessionWriteGuard),只是图标不同。
   *  - 不清 bootstrapFailed、不动 epoch:种入不是一次拉取,不参与乱序保护。
   */
  hydrateFromCache(
    devices: ReadonlyArray<{ deviceId: string; deviceName: string; sessions: readonly Session[] }>,
  ): void {
    let changed = false;
    for (const device of devices) {
      const deviceId = device.deviceId?.trim();
      if (!deviceId || shards.has(deviceId)) continue;
      if (device.sessions.length === 0) continue;
      const deviceName = device.deviceName?.trim() || deviceId;
      const cachedSessions: Session[] = device.sessions.map((session) => ({
        ...session,
        // 历史缓存 / 测试夹具若缺 status，按旧版镜像语义视为 active；否则 active
        // bootstrap 会把它误当成另一个状态桶永久保留下来。
        status: session.status === 'archived' ? 'archived' : 'active',
      }));
      explicitlyRemovedDevices.delete(deviceId);
      shards.set(deviceId, {
        deviceId,
        deviceName,
        connectionStatus: 'connecting',
        sessions: cachedSessions.map((s) => stamp(s, deviceId, deviceName, 'connecting')),
        // 冷缓存只用于首屏，不是本轮权威结果；重连后 active / archived 仍要分别校准。
        loadedStatuses: new Set(),
        completeStatuses: new Set(),
      });
      changed = true;
    }
    if (changed) recompute();
  },

  /** 新一轮 bootstrap 开始：保留旧 shard，但显式进入读取中。 */
  markBootstrapLoading(deviceId: string): void {
    if (!setBootstrapState(deviceId, 'loading')) return;
    subs.forEach((fn) => fn());
  },

  /** bootstrap 永久失败 / 重试耗尽：保留旧 shard，但标明它不是本轮权威结果。 */
  markBootstrapFailed(deviceId: string): void {
    if (!setBootstrapState(deviceId, 'failed')) return;
    subs.forEach((fn) => fn());
  },

  /** 清除已被更新请求抢占的 loading 状态；不把它误报成一次终态失败。 */
  clearBootstrapLoading(deviceId: string): void {
    if (!setSessionStatusLoading(deviceId, 'active', false)) return;
    subs.forEach((fn) => fn());
  },

  /** 只清失败标记的兼容入口；snapshot 成功会由 setDeviceSessions 清掉全部 bootstrap 状态。 */
  clearBootstrapFailure(deviceId: string): void {
    if (!setSessionStatusFailed(deviceId, 'active', false)) return;
    subs.forEach((fn) => fn());
  },

  /**
   * 合并一份有界会话快照。周期 anti-entropy 只拿最近 LIST_LIMIT 条 + 旧置顶，响应缺席
   * 不能证明窗口外会话已归档/删除；因此命中行用权威值替换，未命中行先保留，再由 refresh
   * 层有界补查终态。首次无分片时等价于 setDeviceSessions。
   */
  mergeDeviceSessions(
    deviceId: string,
    deviceName: string,
    rawSessions: readonly Session[],
    status: RemoteSessionStatus = 'active',
    snoozeSnapshot?: SnoozeSnapshot,
  ): void {
    const existing = shards.get(deviceId);
    if (!existing) {
      actions.setDeviceSessions(deviceId, deviceName, rawSessions, status, false, { snoozeSnapshot });
      return;
    }
    // 合并保留窗口外的行，所以「缺席即删除」的判定仍成立：沿用该状态桶原有的完整度，
    // 不在这里降级。周期对账会先 merge 再落完整快照；若这里一律记成不完整，
    // 每轮都会完整→不完整→完整翻转一次，白白通知订阅者并触发本机缓存回写。
    const complete = existing.completeStatuses.has(status);
    const incomingIds = new Set(rawSessions.map((session) => session.id));
    actions.setDeviceSessions(
      deviceId,
      deviceName,
      [
        ...rawSessions,
        // setDeviceSessions already preserves missing companions. Feeding them
        // back as incoming rows would turn a connection restamp into a snapshot.
        ...existing.sessions.filter(
          (session) =>
            session.source !== 'bot' && session.status === status && !incomingIds.has(session.id),
        ),
      ],
      status,
      complete,
      { observedIds: incomingIds, snoozeSnapshot },
    );
  },

  /**
   * 应用一条被控端 `local-db:sessions:patched` 增量(push 驱动镜像核心)。幂等:
   *  - status=deleted → 从分片移除；active/archived → 在两个已加载状态桶间迁移。
   *  - 其它字段(title/pinnedAt/model/effort/...)→ 就地合并。
   *  - 落到未知 session:active 一律重拉；archived 仅在归档桶已加载时重拉，避免后台
   *    为用户尚未查看的历史记录额外取数。
   */
  applyTagCatalog(deviceId: string, tags: unknown): void {
    const shard = shards.get(deviceId);
    // Any list read may also be bringing in new or unarchived tasks. Reconcile
    // every observed bucket after fencing it, not only its first snapshot.
    for (const status of ['active', 'archived'] as const) {
      actions.nextSnapshotEpoch(deviceId, status);
      if (
        shard?.loadedStatuses.has(status) ||
        actions.isSessionStatusLoading(deviceId, status) ||
        (!shard && status === 'active')
      ) {
        requestRemoteReseed(deviceId, status);
      }
    }
    if (!shard) return;
    const catalog = normalizeTaskTags(tags, 256);
    shard.sessions = shard.sessions.map((session) => ({
      ...session,
      tags: reconcileTaskTags(session.tags, catalog),
    }));
    recompute();
  },
  applyPatch(
    deviceId: string,
    sessionId: string,
    rawPatch: Record<string, unknown>,
    source: 'host' | 'snapshot' | 'snooze-receipt' = 'host',
  ): void {
    // A read that confirms archive carries the same unpin as an archive write.
    const statusPatch = source === 'snapshot' && rawPatch.status === 'archived' && rawPatch.pinnedAt !== null
      ? { ...rawPatch, pinnedAt: null }
      : rawPatch;
    // 兼容旧版被控端可能广播数字型 updatedAt：统一转成 ISO 字符串，非法值不覆盖已有字段。
    const patch = (() => {
      if (!Object.prototype.hasOwnProperty.call(statusPatch, 'updatedAt')) return statusPatch;
      if (typeof statusPatch.updatedAt === 'string') return statusPatch;
      const next = { ...statusPatch };
      if (typeof statusPatch.updatedAt === 'number' && Number.isFinite(statusPatch.updatedAt)) {
        next.updatedAt = new Date(statusPatch.updatedAt).toISOString();
      } else {
        delete next.updatedAt;
      }
      return next;
    })();
    // Even an unknown row can be deleted/archived while its first GET is in flight.
    // Usage, reply timestamps and list presentation cannot change its route
    // or lifecycle. These activity-only pushes are
    // dropped before a row exists, so they must not invalidate the only detail
    // capable of loading it. Mixed patches still invalidate; existing rows also
    // retain newer activity through the detail read's per-field merge.
    const changesDetail = Object.keys(patch).some((key) =>
      !activityFieldNames.has(key),
    );
    if (changesDetail) invalidateSessionDetailRead(deviceId, sessionId);
    const deleted = patch.status === 'deleted';
    // 删除清缓存必须放在**所有早退之前**:这个会话可能不在当前(有界)分片里、甚至这台设备
    // 还没有分片,但它完全可能有一份上次打开时留下的消息缓存文件 —— 那时早退就等于把
    // 「别的控制端刚删掉的会话」的正文一直留在盘上,直到 LRU 逐出 / 设备移除 / 登出
    // (review: codex P1)。归档仍可从 Archived / All 打开，必须保留缓存供离线查看。
    if (deleted) clearCachedMessages(deviceId, sessionId);
    // 浏览栈等旁路状态只看得到 sessionId:删除通知必须发在下面所有早退之前,会话不在
    // 当前分片时也要能收到(同一行的消息缓存清理已出于同样理由前置)。
    if (deleted) {
      if (creationPreviews.get(sessionId)?.row.deviceLinkDeviceId === deviceId) {
        dropSessionOverlays(sessionId);
        actions.clearCreationPreview(sessionId);
      }
      emitRemoved(sessionId);
    }
    if (source !== 'snooze-receipt' &&
      (deleted || patch.status !== undefined || patch.snoozedUntil !== undefined || patch.snoozedAt !== undefined)) {
      const previous = shards.get(deviceId)?.sessions.find((row) => row.id === sessionId);
      const changesStatus = deleted || ((patch.status === 'active' || patch.status === 'archived') &&
        previous !== undefined && patch.status !== previous.status);
      const observesSnooze = patch.snoozedUntil !== undefined || patch.snoozedAt !== undefined;
      if (observesSnooze || changesStatus) {
        const snoozePush = source === 'host' && !changesStatus;
        updateSnoozeReceipts(deviceId, (id) => id === sessionId, { snoozePush });
        if (deleted || previous) {
          const pushed = patch as Partial<SnoozeFields>;
          protectSnoozeInOlderSnapshots(deviceId, sessionId, snoozePush && previous ? {
            deviceId, sessionId, epoch: actions.getDeviceLifecycleEpoch(deviceId),
            source: 'push', state: 'ready', writeFinished: true,
            expected: {
              snoozedUntil: pushed.snoozedUntil === undefined ? previous.snoozedUntil : pushed.snoozedUntil,
              snoozedAt: pushed.snoozedAt === undefined ? previous.snoozedAt : pushed.snoozedAt,
            },
          } : undefined);
        }
      }
    }
    emitPatched(deviceId, sessionId, patch as Partial<Session>);
    // 状态迁移叠加层:删除一律让位。active / archived 推送不带 updatedAt,可能是写库前
    // 迟到的旧推送,不动叠加层,交给写库后的列表按内容确认(见 pendingStatuses)。
    if (deleted && pendingStatuses.get(sessionId)?.token.deviceId === deviceId) {
      pendingStatuses.delete(sessionId);
    }
    const shard = shards.get(deviceId);
    if (!shard) return;
    const idx = shard.sessions.findIndex((s) => s.id === sessionId);
    if (idx === -1) {
      if (patch.status === 'active' || patch.sideChatPromoted === true) requestRemoteReseed(deviceId, 'active');
      if (patch.status === 'archived' && shard.loadedStatuses.has('archived')) {
        requestRemoteReseed(deviceId, 'archived');
      }
      return;
    }
    const status = patch.status;
    if (status === 'deleted') {
      // 叠加层随会话一起离场:留着的话 removeDevice 也回收不到(它只遍历分片里还在的
      // 会话),之后 unarchive / reseed 会把边界前的旧预览顶回一个仍是系统占位的
      // 会话上(PR #510 review)。
      dropSessionOverlays(sessionId);
      // 消息冷缓存已在函数开头清掉(那里能覆盖"会话不在分片里"的情形)。
      shard.sessions = shard.sessions.filter((s) => s.id !== sessionId);
      recompute();
      return;
    }
    if (status === 'archived') {
      // 归档后仍保留完整行，供已归档 / 全部筛选直接展示；标题即时预览不跨归档边界。
      dropSessionOverlays(sessionId);
    }
    const wasPinned = shard.sessions[idx]?.pinnedAt != null;
    const unpinned =
      Object.prototype.hasOwnProperty.call(patch, 'pinnedAt') && patch.pinnedAt == null;
    shard.sessions = shard.sessions.map((session) => {
      if (session.id !== sessionId) return session;
      const next = stamp({ ...session, ...(patch as Partial<Session>) },
        shard.deviceId, shard.deviceName, shard.connectionStatus);
      if (!changesDetail) {
        preserveSessionContent(session, next);
        const changes = { ...sessionActivityChanges.get(session) };
        for (const field of activityFields) {
          if (Object.prototype.hasOwnProperty.call(patch, field)) changes[field] = {};
        }
        sessionActivityChanges.set(next, changes);
      }
      return next;
    });
    recompute();
    if (wasPinned && unpinned) requestRemoteReseed(deviceId, 'active');
  },

  /**
   * 设备改名:即时把新名落到该设备分片 + 通知接入器对齐缓存名。设备未并入侧边栏时仅通知。
   * 由设置页 rename 成功后调用(设备名是 Device 元数据,非会话真相)。
   */
  renameDevice(deviceId: string, name: string): void {
    const shard = shards.get(deviceId);
    if (shard && shard.deviceName !== name) {
      shard.deviceName = name;
      shard.sessions = shard.sessions.map((session) =>
        stamp(session, deviceId, name, shard.connectionStatus),
      );
      recompute();
    }
    renameSubs.forEach((fn) => fn(deviceId, name));
  },

  /**
   * 标记某台设备暂不可达,但保留最近一次会话快照。用于 presence offline / relay
   * connecting 等瞬态断线,避免 All Sessions 因网络抖动反复增删远程会话。
   */
  markDeviceDisconnected(deviceId: string): void {
    markDeviceUnreachable(deviceId, 'disconnected');
  },

  /**
   * 标记某台设备「暂时失联、正在重新确认」:relay 瞬时重连时 connected → connecting,
   * 侧栏画检测中而不是离线。已是 disconnected 的不升回 connecting ——那是确认过的离线。
   * 快照代次 / loading 态的失效与 markDeviceDisconnected 完全一样:link 断了,在途读取都作废。
   */
  markDeviceConnecting(deviceId: string): void {
    markDeviceUnreachable(deviceId, 'connecting');
  },

  /** 标记全部已缓存远程设备暂不可达,但不清空侧边栏会话快照。 */
  markAllDisconnected(matchesDevice?: (deviceId: string) => boolean): void {
    markAllUnreachable('disconnected', matchesDevice);
  },

  /** 同 markAllDisconnected,但目标态是 connecting(relay 重连中);已 disconnected 的保持不变。 */
  markAllConnecting(matchesDevice?: (deviceId: string) => boolean): void {
    markAllUnreachable('connecting', matchesDevice);
  },

  /** 移除某台设备的所有远端会话(访问撤销 / 关被控 / 本机禁用控制 / 删除)。 */
  removeDevice(deviceId: string): void {
    removeDeviceInternal(deviceId, true);
  },

  /** 清空所有远端项目(登出 / device-link stopped / 卸载)。 */
  clear(matchesDevice?: (deviceId: string) => boolean): void {
    // Logout, stopped and unmount cancel initialization as well as snapshots.
    const initialDiscoveryChanged = !initialDiscoverySettled;
    initialDiscoveryGeneration += 1;
    initialDiscoverySettled = true;
    if (matchesDevice) {
      for (const sessionId of new Set([
        ...pendingTitlePreview.keys(), ...landedSystemTitles.keys(),
        ...synthesizedPreviewSessions, ...pendingFirstSendAt.keys(),
      ])) {
        const deviceId = sessionDeviceIndex.get(sessionId);
        if (deviceId && matchesDevice(deviceId)) dropSessionOverlays(sessionId);
      }
      for (const deviceId of knownDeviceIds()) {
        if (matchesDevice(deviceId)) removeDeviceInternal(deviceId, false);
      }
      if (initialDiscoveryChanged) subs.forEach((fn) => fn());
      return;
    }
    // 所有设备 epoch 无条件**自增**(不 clear-to-0,见 snapshotEpoch 注释的 ABA):清空时在途
    // 首拉立即失效;下一轮 bootstrap 拿到更高 epoch,不会与清空前的 epoch 撞值把陈旧 snapshot 盖回。
    pendingScheduleIndexTimings.clear();
    const explicitRemovalCleared = explicitlyRemovedDevices.size > 0;
    explicitlyRemovedDevices.clear();
    for (const [k, v] of snapshotEpoch) snapshotEpoch.set(k, v + 1);
    for (const [k, v] of detailDeviceEpoch) detailDeviceEpoch.set(k, v + 1);
    // 登出 / device-link stopped 是明确的生命周期边界:叠加层是本次会话期的临时
    // 显示态,跨过边界后不该复活(也避免长期留存用户输入的文本)。
    const previewsChanged = creationPreviews.size > 0;
    creationPreviews.clear();
    pendingTitlePreview.clear();
    landedSystemTitles.clear();
    synthesizedPreviewSessions.clear();
    pendingFirstSendAt.clear();
    pendingStatuses.clear();
    const bootstrapStateChanged =
      bootstrapLoadingDeviceIds.size > 0 ||
      archivedLoadingDeviceIds.size > 0 ||
      bootstrapFailedDeviceIds.size > 0 ||
      archivedFailedDeviceIds.size > 0;
    if (bootstrapLoadingDeviceIds.size > 0) bootstrapLoadingDeviceIds = new Set();
    if (archivedLoadingDeviceIds.size > 0) archivedLoadingDeviceIds = new Set();
    if (bootstrapFailedDeviceIds.size > 0) bootstrapFailedDeviceIds = new Set();
    if (archivedFailedDeviceIds.size > 0) archivedFailedDeviceIds = new Set();
    if (shards.size === 0) {
      if (previewsChanged) recompute();
      else if (explicitRemovalCleared || bootstrapStateChanged || initialDiscoveryChanged) subs.forEach(fn => fn());
      return;
    }
    shards.clear();
    recompute();
  },

  /** 侧边栏合并点用:当前所有远端会话的扁平列表(引用稳定)。 */
  getMergedRemoteSessions(): Session[] {
    return mergedSnapshot;
  },

  /** 用户界面使用的远端会话投影；旧 Cindy Make 行保留在原始镜像中但不可见。 */
  getVisibleMergedRemoteSessions(): Session[] {
    return visibleMergedSnapshot;
  },

  /**
   * 每台被控设备最近一次可见任务的活跃时间(unix ms)。
   * 复用 `visibleMergedSnapshot`(已过滤隐藏来源并叠加首条发送与创建预览时间戳),
   * 供新建页设备切换器在尚未有本地显式选择记录时,也能按真实最近使用顺序排布对端设备。
   */
  getDeviceLatestActivityAt(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const session of visibleMergedSnapshot) {
      const deviceId = session.deviceLinkDeviceId;
      if (!deviceId || session.status === 'deleted') continue;
      const ts = Date.parse(getSessionListActivityAt(session));
      if (Number.isFinite(ts) && ts > (out[deviceId] ?? 0)) {
        out[deviceId] = ts;
      }
    }
    return out;
  },

  /**
   * 发送瞬间登记标题预览(见 {@link pendingTitlePreview})。只影响投影层显示,
   * 权威标题仍由被控端写回;被控端标题到达后本条自动失效。
   *
   * @param isUserText 这串是用户真正写下的文字(true)还是本地合成的描述(false)。
   *   合成描述对应「被控端会先写占位、之后还要换掉」,要登记成系统占位归属;用户
   *   文字对应的标题可能就此定稿,不能登记(见 {@link landedSystemTitles})。
   */
  setPendingTitlePreview(sessionId: string, title: string, isUserText = true): void {
    const next = title.trim();
    if (!sessionId || !next) return;
    const previous = pendingTitlePreview.get(sessionId);
    if (previous === next) {
      // 同一串重复登记:归属状态也不该翻转(纯附件消息重复触发时保持合成归属)。
      if (!isUserText) synthesizedPreviewSessions.add(sessionId);
      return;
    }
    // 权威标题已经不是系统占位(智能标题已落 / 用户改过名)→ 预览本来就不会生效,
    // 直接 no-op,省掉一次「写入 → recompute → withPendingTitle 立刻回收」的空转。
    // 反过来,合成占位与 fork 占位仍算系统占位:被控端正准备把它们换掉,控制端这
    // 一步就是要抢在隧道往返之前先顶上(review P1)。
    const known = sessionDeviceIndex.get(sessionId);
    if (known) {
      const row = shards.get(known)?.sessions.find((s) => s.id === sessionId);
      if (row && !isSystemOwnedTitle(row)) return;
    }
    // 被顶掉的那条**合成**预览可能还在隧道里飞:用户在附件占位回流之前就打了字时,
    // 旧占位随后才到。它此刻既不等于当前预览、也不在归属表里,会被当成用户手动改名
    // 而把新预览整个丢掉,侧边栏于是回退到附件名直到下一跳(review P1)。先把它记进
    // 归属表,认出它是系统占位、让新预览继续顶着。
    if (previous && synthesizedPreviewSessions.has(sessionId)) {
      landedSystemTitles.set(sessionId, previous);
    }
    if (isUserText) synthesizedPreviewSessions.delete(sessionId);
    else synthesizedPreviewSessions.add(sessionId);
    pendingTitlePreview.set(sessionId, next);
    recompute();
  },

  /**
   * 撤回一次远程标题预览。远端会话已建、但首条消息没交出去时调用 —— 权威标题
   * 仍是哨兵,叠加层会一直把没发出去的话顶在空会话上。
   */
  clearPendingTitlePreview(sessionId: string): void {
    if (!sessionId || !pendingTitlePreview.has(sessionId)) return;
    dropTitleOverlay(sessionId);
    recompute();
  },

  /**
   * 远程新建会话的首条直接交给发件队列时登记(见 {@link pendingFirstSendAt});登记方负责在未受理 / 投递失败时撤回。
   * 被控端写下真实 userSendAt 后自动让位。
   */
  setPendingFirstSend(sessionId: string, sentAtIso: string): void {
    if (!sessionId || !sentAtIso || pendingFirstSendAt.get(sessionId) === sentAtIso) return;
    pendingFirstSendAt.set(sessionId, sentAtIso);
    recompute();
  },

  /** 首条最终没交出去时撤回,让空会话照实回到草稿区。 */
  clearPendingFirstSend(sessionId: string): void {
    if (!sessionId || !pendingFirstSendAt.has(sessionId)) return;
    pendingFirstSendAt.delete(sessionId);
    recompute();
  },

  /**
   * 远程归档 / 恢复的乐观起点(见 {@link pendingStatuses}):投影层立即换桶,分片不动。
   * 同一任务再次 begin 会取代前一次;返回的凭据交给 complete / rollback 收尾。
   */
  beginPendingStatus(
    deviceId: string,
    sessionId: string,
    status: RemoteSessionStatus,
  ): RemotePendingStatusToken {
    const token: RemotePendingStatusToken = { deviceId, sessionId, status };
    pendingStatuses.set(sessionId, {
      token,
      archivedAt: status === 'archived' ? new Date().toISOString() : null,
      fence: null,
      toleratedMismatch: false,
    });
    recompute();
    return token;
  },

  /**
   * 写库成功:用被控端返回的行(status / pinnedAt / archivedAt / updatedAt)就地落进分片,不等
   * `sessions:patched` 回流;叠加层留到写库后的新列表确认为止。凭据已被取代 / 设备
   * 已移除时 no-op —— 旧写库的结果不能盖过更新的一次迁移,权威值交给 push 回流。
   */
  completePendingStatus(
    token: RemotePendingStatusToken,
    persisted?: Partial<Session> | null,
  ): boolean {
    const entry = pendingStatuses.get(token.sessionId);
    if (entry?.token !== token) return false;
    entry.fence = {
      active: snapshotEpoch.get(snapshotEpochKey(token.deviceId, 'active')) ?? 0,
      archived: snapshotEpoch.get(snapshotEpochKey(token.deviceId, 'archived')) ?? 0,
    };
    const patch: Record<string, unknown> = { status: token.status };
    if (persisted && Object.prototype.hasOwnProperty.call(persisted, 'pinnedAt')) {
      patch.pinnedAt = persisted.pinnedAt ?? null;
    } else if (token.status === 'archived') {
      patch.pinnedAt = null;
    }
    if (persisted && Object.prototype.hasOwnProperty.call(persisted, 'archivedAt')) {
      entry.archivedAt = persisted.archivedAt ?? null;
      patch.archivedAt = entry.archivedAt;
    } else {
      entry.archivedAt = null;
      patch.archivedAt = null;
    }
    if (typeof persisted?.updatedAt === 'string') patch.updatedAt = persisted.updatedAt;
    actions.applyPatch(token.deviceId, token.sessionId, patch);
    return true;
  },

  /** 凭据仍是该任务最新的一次迁移(未被后来的 begin 取代、未被删除 / 设备移除回收)。 */
  isPendingStatusCurrent(token: RemotePendingStatusToken): boolean {
    return pendingStatuses.get(token.sessionId)?.token === token;
  },

  /** 写库失败 / 用户取消:撤掉叠加层,行回到权威位置。凭据已被取代时 no-op。 */
  rollbackPendingStatus(token: RemotePendingStatusToken): boolean {
    if (pendingStatuses.get(token.sessionId)?.token !== token) return false;
    pendingStatuses.delete(token.sessionId);
    recompute();
    return true;
  },

  /** 测试专用:清空标题预览、首条发送与状态迁移叠加层。 */
  __resetPendingTitlePreviewForTest(): void {
    pendingTitlePreview.clear();
    landedSystemTitles.clear();
    synthesizedPreviewSessions.clear();
    pendingFirstSendAt.clear();
    pendingStatuses.clear();
  },

  /** 测试专用:清空 origin 钉子(生产期刻意不清,见 pinnedOrigins)。 */
  __resetPinnedOriginsForTest(): void {
    pinnedOrigins.clear();
    recompute();
  },

  /** A verified detail can populate one row while both full lists remain pending. */
  addSessionDetail(deviceId: string, row: Session): void {
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const shard = shards.get(deviceId) ?? {
      deviceId, deviceName: '', connectionStatus: 'connected', sessions: [],
      loadedStatuses: new Set<RemoteSessionStatus>(), completeStatuses: new Set<RemoteSessionStatus>(),
    };
    if (shard.sessions.some(session => session.id === row.id)) {
      if (explicitRemovalCleared) subs.forEach((fn) => fn());
      return;
    }
    shards.set(deviceId, {
      ...shard,
      sessions: [...shard.sessions, stamp(row, deviceId, shard.deviceName, shard.connectionStatus)],
    });
    recompute();
  },

  /** refresh anti-entropy 用:取某设备当前缓存分片，调用方只读。 */
  getDeviceSessions(deviceId: string, status?: RemoteSessionStatus): readonly Session[] {
    const sessions = shards.get(deviceId)?.sessions ?? EMPTY;
    return status ? sessions.filter((session) => session.status === status) : sessions;
  },

  /** Cancel pending work on disconnect/removal without cancelling ordinary fresh reads. */
  getDeviceLifecycleEpoch(deviceId: string): number {
    const epoch = detailDeviceEpoch.get(deviceId) ?? 0;
    detailDeviceEpoch.set(deviceId, epoch);
    return epoch;
  },

  /** Track affected task IDs only while this snapshot may still publish. */
  beginSnoozeSnapshot(deviceId: string): SnoozeSnapshot {
    const snapshot = { deviceId, fences: new Map<string, SnoozeFence | undefined>() };
    pendingSnoozeSnapshots.add(snapshot);
    return {
      protects: (sessionId) => snapshot.fences.has(sessionId) ||
        hasUnacknowledgedSnooze(deviceId, sessionId),
      observe: (sessionId, observed) => {
        if (observed !== 'membership-conflict' && observed.snoozedUntil === undefined) return;
        const pendingWrite = observePendingSnoozeWrites(deviceId, sessionId, observed, 'overlap');
        const fence = snapshot.fences.get(sessionId);
        if (fence?.expected && !(pendingWrite && fence.source === 'push') && hasSnoozeConflict(observed, fence.expected)) {
          void reconcileSnooze(fence);
        }
      },
      release: () => {
        pendingSnoozeSnapshots.delete(snapshot);
        for (const receipt of snapshot.fences.values()) if (receipt) forgetSnoozeFence(receipt);
      },
    };
  },

  /** A successful write fills in the mirror unless the host has better evidence. */
  captureSnoozeReceipt(deviceId: string, sessionId: string): {
    apply: (fields: SnoozeFields) => Promise<void>;
    release: () => void;
  } {
    const mirrored = () => shards.get(deviceId)?.sessions.find((session) => session.id === sessionId);
    const receipt: SnoozeFence = {
      deviceId,
      sessionId,
      epoch: actions.getDeviceLifecycleEpoch(deviceId),
      source: 'write',
      state: mirrored() ? 'pending' : 'superseded',
      writeFinished: false,
    };
    snoozeFences.add(receipt);
    return {
      apply: async (fields) => {
        if (!isCurrentSnoozeFence(receipt)) return;
        const current = mirrored();
        if (!current) return;
        const sawPush = receipt.state === 'conflicted';
        // Set insertion order is dispatch order. A failed later write does not
        // displace an earlier success, and a receipt is not a host observation.
        updateSnoozeReceipts(deviceId, (id) => id === sessionId, { before: receipt });
        protectSnoozeInOlderSnapshots(deviceId, sessionId, receipt);
        receipt.state = 'ready';
        receipt.expected = fields;
        if (sawPush) {
          invalidateSessionDetailRead(deviceId, sessionId);
          if (!sameSnooze(current, fields)) {
            await reconcileSnooze(receipt);
            return;
          }
        } else {
          actions.applyPatch(deviceId, sessionId, fields, 'snooze-receipt');
        }
        // The receipt still renders immediately for conflicts with reads only.
        if (hasSnoozeConflict(receipt.observation, fields)) void reconcileSnooze(receipt);
      },
      release: () => {
        const failed = isUnacknowledgedSnooze(receipt, deviceId, sessionId);
        receipt.writeFinished = true;
        const observed = receipt.unconfirmedOnFailure;
        if (failed && observed) {
          const pending = observePendingSnoozeWrites(deviceId, sessionId, observed, 'overlap');
          const current = mirrored();
          if (!pending && current && hasSnoozeConflict(observed, current)) {
            receipt.state = 'ready';
            void reconcileSnooze(receipt);
          }
        }
        forgetSnoozeFence(receipt);
      },
    };
  },

  /** A detail read must not roll back a newer push, deletion, or device lifecycle. */
  captureSessionRead(deviceId: string, sessionId: string): (() => boolean) & { mergeActivity: (detail: Session) => Session } {
    const beforeRow = shards.get(deviceId)?.sessions.find((session) => session.id === sessionId);
    const before = sessionContentOrigin(beforeRow);
    const beforeActivity = beforeRow ? sessionActivityChanges.get(beforeRow) : undefined;
    const deviceEpoch = detailDeviceEpoch.get(deviceId) ?? 0;
    detailDeviceEpoch.set(deviceId, deviceEpoch);
    const detailKey = `${deviceId}\u0000${sessionId}`;
    const patchEpoch = detailPatchEpoch.get(detailKey) ?? 0;
    detailPatchEpoch.set(detailKey, patchEpoch);
    const isCurrent = () =>
      !hasUnacknowledgedSnooze(deviceId, sessionId) &&
      sessionContentOrigin(
        shards.get(deviceId)?.sessions.find((session) => session.id === sessionId),
      ) === before &&
      detailDeviceEpoch.get(deviceId) === deviceEpoch &&
      detailPatchEpoch.get(detailKey) === patchEpoch;
    return Object.assign(isCurrent, {
      mergeActivity(detail: Session): Session {
        const current = shards.get(deviceId)?.sessions.find((session) => session.id === sessionId);
        if (!current || !isCurrent()) return detail;
        const changes = sessionActivityChanges.get(current);
        const overrides: Partial<Session> = {};
        for (const field of activityFields) {
          if (changes?.[field] && changes[field] !== beforeActivity?.[field]) {
            Object.assign(overrides, { [field]: current[field] });
          }
        }
        return { ...detail, ...overrides };
      },
    });
  },

  /** 该设备的指定状态桶是否已成功拿到过权威列表（权威空数组也算）。 */
  hasLoadedSessionStatus(deviceId: string, status: RemoteSessionStatus): boolean {
    return shards.get(deviceId)?.loadedStatuses.has(status) ?? false;
  },

  hasCompleteSessionSnapshot(deviceId: string, status: RemoteSessionStatus): boolean {
    return shards.get(deviceId)?.completeStatuses.has(status) ?? false;
  },

  /** 按需状态桶开始读取；重复调用保持幂等。 */
  markSessionStatusLoading(deviceId: string, status: RemoteSessionStatus): void {
    const loadingChanged = setSessionStatusLoading(deviceId, status, true);
    const failureCleared = setSessionStatusFailed(deviceId, status, false);
    if (!loadingChanged && !failureCleared) return;
    subs.forEach((fn) => fn());
  },

  /** 指定状态桶当前是否在读取；供按 device+status 单飞判断。 */
  isSessionStatusLoading(deviceId: string, status: RemoteSessionStatus): boolean {
    return (status === 'active' ? bootstrapLoadingDeviceIds : archivedLoadingDeviceIds).has(
      deviceId,
    );
  },

  /** 按需状态桶读取失败 / 被抢占时清 loading，不影响另一个状态桶的请求。 */
  clearSessionStatusLoading(deviceId: string, status: RemoteSessionStatus): void {
    if (!setSessionStatusLoading(deviceId, status, false)) return;
    subs.forEach((fn) => fn());
  },

  /** 指定状态桶读取终态失败：清 loading 并保留可见失败态。 */
  markSessionStatusFailed(deviceId: string, status: RemoteSessionStatus): void {
    const loadingCleared = setSessionStatusLoading(deviceId, status, false);
    const failureChanged = setSessionStatusFailed(deviceId, status, true);
    if (!loadingCleared && !failureChanged) return;
    subs.forEach((fn) => fn());
  },

  /** 远端任务当前标题(含标题预览),按 id 索引;未知任务返回 null。 */
  getSessionTitle(sessionId: string): string | null {
    return sessionTitleIndex.get(sessionId)?.trim() || null;
  },

  /**
   * origin 判定:给定 sessionId 返回其所属被控设备 deviceId;本地会话返回 undefined。
   * 传输层 / SessionView / 消息分页据此决定走本机 IPC 还是 deviceLink 隧道。
   */
  getSessionDeviceId(sessionId: string): string | undefined {
    return sessionDeviceIndex.get(sessionId);
  },

  /**
   * 远程新建会话后**立刻**登记归属(见 pinnedOrigins)。只让 origin 判定即刻可用,不制造会话行;
   * 权威快照回流后由分片派生值接管。幂等。
   */
  pinSessionOrigin(deviceId: string, sessionId: string): void {
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    if (pinnedOrigins.get(sessionId) === deviceId) {
      if (explicitRemovalCleared) subs.forEach((fn) => fn());
      return;
    }
    pinnedOrigins.set(sessionId, deviceId);
    recompute();
  },

  /** 取设备友好名(tooltip / 日志用)。 */
  getDeviceName(deviceId: string): string | undefined {
    return shards.get(deviceId)?.deviceName;
  },

  /** 当前是否保留着该设备的远程会话快照(connected 或 disconnected 都算)。 */
  hasDevice(deviceId: string): boolean {
    return shards.has(deviceId);
  },

  /** 该设备是否是经 removeDevice() 明确移出镜像(而非整库 clear/卸载)。 */
  wasDeviceExplicitlyRemoved(deviceId: string): boolean {
    return explicitlyRemovedDevices.has(deviceId);
  },

  /** 当前在线可控的被控设备 id 列表。断线缓存仍显示,但不算 host online。 */
  getDeviceIds(): string[] {
    return [...shards.values()]
      .filter((shard) => shard.connectionStatus === 'connected')
      .map((shard) => shard.deviceId);
  },

  /**
   * **保留着分片的全部**设备 id(connected + disconnected)。
   *
   * 与 `getDeviceIds()` 的区别是刻意的,两者不可混用:那个是「在线可控」语义(anti-entropy
   * 轮询、Stop 按钮的 host-online 判定都只该看在线设备);这个是「本端还留着谁的镜像」语义,
   * 给需要遍历全部留存分片的场景用 —— 冷缓存回写(断连设备也要写进快照,否则下次冷启动
   * 就恢复不出它)、以及按权威列表收掉缺席分片(缓存种入的分片一律是 disconnected,
   * 用 connected-only 的访问器根本遍历不到它们)。见 review(codex P1)。
   */
  getAllDeviceIds(): string[] {
    return [...shards.keys()];
  },

  /** 机器切换栏用:当前已同步或保留断线缓存的被控设备摘要列表(引用稳定 + 稳定排序)。 */
  getDeviceList(): RemoteDeviceSummary[] {
    return deviceListSnapshot;
  },

  /** 正在读取任务快照的设备 id（可同时保留旧 shard）。 */
  getBootstrapLoadingDeviceIds(): ReadonlySet<string> {
    return bootstrapLoadingDeviceIds;
  },

  /** 最新一轮任务快照已终态失败的设备 id（可同时保留旧 shard）。 */
  getBootstrapFailedDeviceIds(): ReadonlySet<string> {
    return bootstrapFailedDeviceIds;
  },

  /** 正在按需读取 archived 桶的设备；不得污染 active bootstrap 的全局就绪信号。 */
  getArchivedLoadingDeviceIds(): ReadonlySet<string> {
    return archivedLoadingDeviceIds;
  },

  /** archived 桶最新一次读取失败的设备；只由 archived/all 侧栏筛选消费。 */
  getArchivedFailedDeviceIds(): ReadonlySet<string> {
    return archivedFailedDeviceIds;
  },

  /** 已成功加载 archived 权威列表的设备；用于隔离尚未完成的 active 前置 bootstrap。 */
  getArchivedLoadedDeviceIds(): ReadonlySet<string> {
    return archivedLoadedDeviceIds;
  },

  /** snapshot 乱序保护:发起一次全量拉取前取新 epoch。 */
  nextSnapshotEpoch(deviceId: string, status: RemoteSessionStatus = 'active'): number {
    const key = snapshotEpochKey(deviceId, status);
    const n = (snapshotEpoch.get(key) ?? 0) + 1;
    snapshotEpoch.set(key, n);
    return n;
  },

  /** snapshot 乱序保护:await 回来后判断本次拉取是否仍是最新一次(否则丢弃结果)。 */
  isLatestSnapshotEpoch(
    deviceId: string,
    epoch: number,
    status: RemoteSessionStatus = 'active',
  ): boolean {
    return snapshotEpoch.get(snapshotEpochKey(deviceId, status)) === epoch;
  },
};

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

/** 订阅设备改名通知(接入器据此对齐缓存名)。 */
function subscribeRename(fn: (deviceId: string, name: string) => void): () => void {
  renameSubs.add(fn);
  return () => {
    renameSubs.delete(fn);
  };
}

/**
 * 订阅「远端会话已消失」(被控端删除任务 / 设备移除)。与 `subscribe` 不同,它只报消失的
 * sessionId,不覆盖其它变更 —— 旁路状态拿不到本机 sessions 的 patch 广播,只能靠这条。
 */
export function subscribeRemoteSessionRemoval(fn: (sessionId: string) => void): () => void {
  removedSubs.add(fn);
  return () => {
    removedSubs.delete(fn);
  };
}

export function subscribeRemoteSessionPatches(fn: RemoteSessionPatchListener): () => void {
  patchSubs.add(fn);
  return () => {
    patchSubs.delete(fn);
  };
}

/** listing tier 挂载时注册「重拉某设备」的实现;卸载时传 null 清。 */
export function setRemoteReseedImpl(
  fn: ((deviceId: string, status: RemoteSessionStatus) => void) | null,
): void {
  reseedImpl = fn;
}

/** listing tier 挂载时注册「重试首次 sessions bootstrap」实现；卸载时传 null 清。 */
export function setRemoteSessionBootstrapRetryImpl(fn: ((deviceId: string) => void) | null): void {
  bootstrapRetryImpl = fn;
}

/**
 * 请求重拉某被控设备的会话列表(reconcile)。由 push 消费侧调用:
 *  - `sessions:created`(无 row 数据)→ 重拉该设备;
 *  - applyPatch 收到未知 session 的 status=active(unarchive)→ 重拉补回。
 * 实现(含防抖)由 listing tier 注入;未挂载时 no-op。
 */
export function requestRemoteReseed(
  deviceId: string,
  status: RemoteSessionStatus = 'active',
): void {
  reseedImpl?.(deviceId, status);
}

/**
 * 侧栏状态筛选按需确保远程状态桶已加载。active 由 listing tier 常驻同步；archived
 * 仅在用户查看「已归档 / 全部」时调用。请求在途或桶已权威落地时 no-op。
 */
export function requestRemoteSessionStatus(deviceId: string, status: RemoteSessionStatus): void {
  if (actions.hasLoadedSessionStatus(deviceId, status)) return;
  retryRemoteSessionStatus(deviceId, status);
}

/** 失败恢复入口：忽略“曾成功加载”标记，强制按 device+status 重新拉取。 */
export function retryRemoteSessionStatus(deviceId: string, status: RemoteSessionStatus): void {
  if (actions.isSessionStatusLoading(deviceId, status)) return;
  if (!reseedImpl) return;
  actions.markSessionStatusLoading(deviceId, status);
  reseedImpl(deviceId, status);
}

/** 用户可见错误态的重试入口：重新订阅并拉取该设备的首次任务快照。 */
export function retryRemoteSessionBootstrap(deviceId: string): void {
  bootstrapRetryImpl?.(deviceId);
}

/** 组件内订阅:单个远端任务的当前标题(按 id 索引,不随其它任务变化而扫描列表)。传 deviceId 时仅在该设备持有该任务时返回。 */
export function useRemoteSessionTitle(sessionId: string | undefined, deviceId?: string): string | null {
  return useSyncExternalStore(subscribe, () => {
    if (!sessionId) return null;
    if (deviceId && actions.getSessionDeviceId(sessionId) !== deviceId) return null;
    return actions.getSessionTitle(sessionId);
  });
}

/** 组件内订阅:返回扁平远端会话快照(喂给 sidebar 合并点)。 */
export function useRemoteProjectSessions(): Session[] {
  return useSyncExternalStore(subscribe, actions.getVisibleMergedRemoteSessions);
}

/** Per-session selector over remoteProjectsStore: avoids re-rendering the active view when unrelated remote tasks update. */
export function useRemoteProjectSessionById(sessionId: string | undefined): Session | null {
  const getSnapshot = useCallback((): Session | null => {
    if (!sessionId) return null;
    return actions.getVisibleMergedRemoteSessions().find((s) => s.id === sessionId) ?? null;
  }, [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useRemoteSessionDeviceId(sessionId: string | undefined): string | undefined {
  const getSnapshot = useCallback(
    (): string | undefined => (sessionId ? actions.getSessionDeviceId(sessionId) : undefined),
    [sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useStickyRemoteSessionDeviceId(sessionId: string | undefined): string | undefined {
  const getSnapshot = useCallback(
    (): string | undefined => (sessionId ? getStickySessionDeviceId(sessionId) : undefined),
    [sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Initial discovery settled, was cancelled, or exceeded the startup route's wait budget. */
export function useRemoteInitialDiscoverySettled(): boolean {
  return useSyncExternalStore(subscribe, actions.getInitialDiscoverySettled);
}

/** 组件内订阅:返回当前已连接的被控设备摘要列表(机器切换栏 chips)。 */
export function useRemoteDevices(): RemoteDeviceSummary[] {
  return useSyncExternalStore(subscribe, actions.getDeviceList);
}

/** 组件内订阅：bootstrap 已终态失败、下一次重试尚未开始的设备集合。 */
export function useRemoteBootstrapFailedDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getBootstrapFailedDeviceIds);
}

/** 归档状态按需读取中的设备；与 active bootstrap loading 严格隔离。 */
export function useRemoteArchivedLoadingDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getArchivedLoadingDeviceIds);
}

/** 归档状态按需读取失败的设备；与 active bootstrap failure 严格隔离。 */
export function useRemoteArchivedFailedDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getArchivedFailedDeviceIds);
}

/** 已成功拿到 archived 权威列表的设备（权威空数组也算）。 */
export function useRemoteArchivedLoadedDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getArchivedLoadedDeviceIds);
}

/** 组件内订阅：当前正在重新读取任务快照的设备集合。 */
export function useRemoteBootstrapLoadingDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getBootstrapLoadingDeviceIds);
}

/** 非组件上下文(presence 订阅器 / 传输层)读写入口。 */
export const remoteProjectsStore = {
  ...actions,
  subscribe,
  subscribeRename,
  subscribeRemoved: subscribeRemoteSessionRemoval,
  subscribePatches: subscribeRemoteSessionPatches,
};

/** 便捷导出:传输层只关心 origin 判定。 */
export function getSessionDeviceId(sessionId: string): string | undefined {
  return actions.getSessionDeviceId(sessionId);
}

/**
 * 同步读:该设备的 shard 是否**明确标记为断线**。给周期性远程调用(如 PR 状态
 * 刷新)做"注定失败就别发"的前置判断。语义刻意收窄成三值里只认一种:
 *   - 'disconnected' → true(断线快照仍在侧栏展示,正是要跳过的长离线场景);
 *   - 'connected' 或 shard 不存在 → false(不知道就照常尝试,fail-open——
 *     shard 尚未建立时不能把首次查询吞掉,设备已移除时会话行随之消失、
 *     消费者自然注销,不需要这里兜)。
 */
export function isRemoteDeviceMarkedDisconnected(deviceId: string): boolean {
  return shards.get(deviceId)?.connectionStatus === 'disconnected';
}

export function useRemoteSessionScheduleInfo(
  sessionId: string,
  deviceId?: string | null,
): AutomationScheduleSessionInfo | undefined {
  return useSyncExternalStore(
    subscribe,
    () => actions.getSessionScheduleInfo(sessionId, deviceId),
    () => undefined,
  );
}

export function getRemoteScheduleIndex(): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  return mergedScheduleIndex;
}

export function useRemoteScheduleIndex(): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  return useSyncExternalStore(
    subscribe,
    getRemoteScheduleIndex,
    getRemoteScheduleIndex,
  );
}

export function useRemoteUnreadScheduleRows(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => unreadScheduleRows, () => unreadScheduleRows);
}

export function useRemoteFailedScheduleRows(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => failedScheduleRows, () => failedScheduleRows);
}

export function useRemoteSessionScheduleBindings(
  deviceId: string | null | undefined,
  sessionId: string,
): readonly ScheduleBinding[] {
  return useSyncExternalStore(
    subscribe,
    () => deviceId ? actions.getSessionScheduleBindings(deviceId, sessionId) : EMPTY_SCHEDULE_BINDINGS,
    () => EMPTY_SCHEDULE_BINDINGS,
  );
}
