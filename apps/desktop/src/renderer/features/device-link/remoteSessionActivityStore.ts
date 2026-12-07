import { useMemo, useSyncExternalStore } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  isSessionRightStatusWaitingOrError,
  resolveSessionRightStatus,
} from '@cindy/maker-shared/session-activity';
import {
  createRemoteAttentionSuppression,
  isRemoteActivitySuppressed,
  type OptimisticRemoteAttentionSuppression,
  type RemoteAttentionReadIntent,
} from '@cindy/maker-shared/optimistic-read-state';

export type RemoteSessionActivityPhase = 'running' | 'needs-interaction' | 'completed' | 'error';

export interface RemoteSessionActivity {
  completionToken?: string;
  sessionId: string;
  phase: RemoteSessionActivityPhase;
  compactDetail: string;
  summaryFormat?: 'plain-text';
  workingPhase?: string;
  interactionKind?: string;
  attention: boolean;
  completionNotification?: 'pending' | 'teammate' | 'silent';
  turnInboxPolicy?: 'silent' | 'notify';
  /**
   * 这条未读终态是被控端的相位快照**补出来**的(不是收到的推送)。
   * 补出来的条目要继续对账:被控端那边已读之后,这个绿点 / 红点得被清掉 ——
   * 而清掉它要靠下一次相位读,没有活跃条目时那次读根本不会发(评审 P2)。
   */
  recovered?: boolean;
}

export function isRemoteSessionActivityActive(
  activity: RemoteSessionActivity | undefined,
): boolean {
  return activity?.phase === 'running' || activity?.phase === 'needs-interaction';
}

const listeners = new Set<(deviceId?: string, sessionId?: string) => void>();
const actionableListeners = new Set<() => void>();
const activityByDevice = new Map<string, Map<string, RemoteSessionActivity>>();
const EMPTY_ACTIONABLE_REMOTE_ACTIVITIES: ReadonlyMap<string, RemoteSessionActivity> = new Map();
let actionableRemoteActivities: ReadonlyMap<string, RemoteSessionActivity> = EMPTY_ACTIONABLE_REMOTE_ACTIVITIES;
type StoredRemoteAttention = OptimisticRemoteAttentionSuppression & { confirmed: boolean };
const suppressedByDevice = new Map<string, Map<string, StoredRemoteAttention>>();
const activityPushSeqByDevice = new Map<string, Map<string, number>>();
let activityPushSeqCounter = 0;
let revision = 0;

export function remoteActionableActivityKey(sessionId: string, deviceId: string): string {
  return `${deviceId}\0${sessionId}`;
}

function syncActionableRemoteActivities(): boolean {
  const next = new Map<string, RemoteSessionActivity>();
  for (const [deviceId, entries] of activityByDevice) {
    for (const [sessionId] of entries) {
      const visible = getRemoteSessionActivity(sessionId, deviceId);
      if (!visible) continue;
      if (isSessionRightStatusWaitingOrError(resolveSessionRightStatus(visible))) {
        next.set(remoteActionableActivityKey(sessionId, deviceId), visible);
      }
    }
  }
  if (
    next.size === actionableRemoteActivities.size
    && [...next].every(([key, value]) => {
      const prev = actionableRemoteActivities.get(key);
      return prev !== undefined && prev.phase === value.phase && prev.attention === value.attention;
    })
  ) {
    return false;
  }
  actionableRemoteActivities = next.size === 0 ? EMPTY_ACTIONABLE_REMOTE_ACTIVITIES : next;
  return true;
}

function clearSuppressionEntry(deviceId: string, sessionId: string): void {
  const map = suppressedByDevice.get(deviceId);
  if (!map?.delete(sessionId)) return;
  if (map.size === 0) suppressedByDevice.delete(deviceId);
}

function bumpActivityPushSeq(deviceId: string, sessionId: string): void {
  activityPushSeqCounter += 1;
  let seqs = activityPushSeqByDevice.get(deviceId);
  if (!seqs) {
    seqs = new Map();
    activityPushSeqByDevice.set(deviceId, seqs);
  }
  seqs.set(sessionId, activityPushSeqCounter);
}

export function snapshotRemoteSessionActivityPushSeqs(deviceId: string): ReadonlyMap<string, number> {
  const seqs = activityPushSeqByDevice.get(deviceId);
  return seqs ? new Map(seqs) : new Map();
}

function writeRemoteSessionActivityEntry(
  sessionId: string,
  deviceId: string,
  next: RemoteSessionActivity,
): void {
  let activityMap = activityByDevice.get(deviceId);
  if (!activityMap) {
    activityMap = new Map();
    activityByDevice.set(deviceId, activityMap);
  }
  activityMap.set(sessionId, next);
  emit(deviceId, sessionId);
}

function emit(deviceId?: string, sessionId?: string): void {
  revision++;
  const actionableChanged = syncActionableRemoteActivities();
  for (const l of listeners) l(deviceId, sessionId);
  if (actionableChanged) {
    for (const l of actionableListeners) l();
  }
}

function isPhase(value: unknown): value is RemoteSessionActivityPhase {
  return (
    value === 'running' ||
    value === 'needs-interaction' ||
    value === 'completed' ||
    value === 'error'
  );
}

/**
 * 被控端可能报的相位名。`SessionActivityPhase` 是开放集(shared/src/sessionActivity.ts),
 * 版本错配时更新的被控端可能报出我们不认识的相位 —— 认不出的相位按「证据不足」处理。
 */
const KNOWN_HOST_PHASES = new Set(['idle', 'running', 'needs-interaction', 'completed', 'error']);

function sameActivity(a: RemoteSessionActivity, b: RemoteSessionActivity): boolean {
  return (
    a.completionToken === b.completionToken &&
    a.turnInboxPolicy === b.turnInboxPolicy &&
    a.phase === b.phase &&
    a.compactDetail === b.compactDetail &&
    a.summaryFormat === b.summaryFormat &&
    a.workingPhase === b.workingPhase &&
    a.interactionKind === b.interactionKind &&
    a.completionNotification === b.completionNotification &&
    a.recovered === b.recovered &&
    a.attention === b.attention
  );
}

export function subscribeRemoteSessionActivity(
  listener: (deviceId?: string, sessionId?: string) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRemoteSessionActivity(
  sessionId: string,
  deviceId: string | null | undefined,
): RemoteSessionActivity | undefined {
  const activity = deviceId ? activityByDevice.get(deviceId)?.get(sessionId) : undefined;
  return (activity?.phase === 'completed' || activity?.phase === 'error') && !activity.attention
    ? undefined
    : activity;
}

export function getRemoteTurnInboxPolicy(sessionId: string, deviceId: string): RemoteSessionActivity['turnInboxPolicy'] {
  return activityByDevice.get(deviceId)?.get(sessionId)?.turnInboxPolicy;
}

export function acknowledgeRemoteSessionActivity(
  sessionId: string,
  deviceId: string,
  intent: RemoteAttentionReadIntent,
): ((accepted: boolean) => void) | undefined {
  if (!deviceId || !sessionId) return undefined;
  const current = getRemoteSessionActivity(sessionId, deviceId);
  const suppression = createRemoteAttentionSuppression(current, intent);
  let suppressedMap = suppressedByDevice.get(deviceId);
  let receipt = suppressedMap?.get(sessionId);
  if (suppression && current) {
    if (!suppressedMap) {
      suppressedMap = new Map();
      suppressedByDevice.set(deviceId, suppressedMap);
    }
    receipt = { ...suppression, confirmed: false };
    suppressedMap.set(sessionId, receipt);
    activityByDevice.get(deviceId)!.set(sessionId, { ...current, attention: false });
    emit(deviceId, sessionId);
  }
  if (!receipt || receipt.confirmed || (receipt.phase === 'error' && intent === 'passive')) return undefined;
  const expected = receipt;
  return accepted => {
    if (suppressedByDevice.get(deviceId)?.get(sessionId) !== expected || expected.confirmed) return;
    if (accepted && expected.completionToken) {
      expected.confirmed = true;
      return;
    }
    clearSuppressionEntry(deviceId, sessionId);
    if (accepted) return;
    const activities = activityByDevice.get(deviceId);
    const hidden = activities?.get(sessionId);
    if (!hidden || hidden.attention) return;
    activities!.set(sessionId, { ...hidden, attention: true });
    emit(deviceId, sessionId);
  };
}

export function acknowledgeSharedTaskCompletion(sessionId: string, deviceId: string): void {
  if (!isSharedTaskPeer(deviceId)) return;
  acknowledgeRemoteSessionActivity(sessionId, deviceId, 'passive');
}

export function forgetLegacySharedTaskCompletions(deviceId: string): void {
  if (!isSharedTaskPeer(deviceId)) return;
  const activities = activityByDevice.get(deviceId);
  if (!activities) return;
  for (const [sessionId, activity] of activities) {
    if (activity.phase === 'completed' && !activity.attention && !activity.completionToken) {
      removeRemoteSessionActivityEntry(sessionId, deviceId);
    }
  }
}

export function useRemoteSessionActivity(
  sessionId: string,
  deviceId: string | null | undefined,
): RemoteSessionActivity | undefined {
  return useSyncExternalStore(
    subscribeRemoteSessionActivity,
    () => getRemoteSessionActivity(sessionId, deviceId),
    () => getRemoteSessionActivity(sessionId, deviceId),
  );
}

export function useRemoteSessionsPhaseMap(
  sessions: readonly { id: string; deviceLinkDeviceId?: string | null }[],
): ReadonlyMap<string, RemoteSessionActivityPhase> {
  const getSnapshot = (): string => {
    let key = '';
    for (const { id, deviceLinkDeviceId } of sessions) {
      const phase = getRemoteSessionActivity(id, deviceLinkDeviceId)?.phase;
      if (phase) key += `${id}:${phase}|`;
    }
    return key;
  };
  const key = useSyncExternalStore(subscribeRemoteSessionActivity, getSnapshot, getSnapshot);
  return useMemo(() => {
    const map = new Map<string, RemoteSessionActivityPhase>();
    for (const pair of key.split('|')) {
      if (!pair) continue;
      const sep = pair.lastIndexOf(':');
      map.set(pair.slice(0, sep), pair.slice(sep + 1) as RemoteSessionActivityPhase);
    }
    return map;
  }, [key]);
}

export function getRemoteSessionActivityRevision(): number {
  return revision;
}

const subscribeNever = () => () => {};

function subscribeActionableRemoteActivities(listener: () => void): () => void {
  actionableListeners.add(listener);
  return () => {
    actionableListeners.delete(listener);
  };
}

function getActionableRemoteActivities(): ReadonlyMap<string, RemoteSessionActivity> {
  return actionableRemoteActivities;
}

function getEmptyActionableRemoteActivities(): ReadonlyMap<string, RemoteSessionActivity> {
  return EMPTY_ACTIONABLE_REMOTE_ACTIVITIES;
}

export function useActionableRemoteSessionActivities(
  enabled = true,
): ReadonlyMap<string, RemoteSessionActivity> {
  return useSyncExternalStore(
    enabled ? subscribeActionableRemoteActivities : subscribeNever,
    enabled ? getActionableRemoteActivities : getEmptyActionableRemoteActivities,
    enabled ? getActionableRemoteActivities : getEmptyActionableRemoteActivities,
  );
}

export function useRemoteSessionActivityRevision(): number {
  return useSyncExternalStore(subscribeRemoteSessionActivity, getRemoteSessionActivityRevision, getRemoteSessionActivityRevision);
}

export function applyRemoteSessionActivity(deviceId: string, payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const p = payload as Record<string, unknown>;
  const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
  if (!deviceId || !sessionId) return;
  bumpActivityPushSeq(deviceId, sessionId);
  if (!isPhase(p.phase)) return;
  const attention = p.attention === true;
  const turnInboxPolicy = p.phase === 'completed' && (p.turnInboxPolicy === 'silent' || p.turnInboxPolicy === 'notify')
    ? p.turnInboxPolicy : undefined;
  const keep = p.phase === 'running' || p.phase === 'needs-interaction' || attention || turnInboxPolicy !== undefined;
  if (!keep) {
    removeRemoteSessionActivityEntry(sessionId, deviceId);
    return;
  }
  const next: RemoteSessionActivity = {
    ...(typeof p.completionToken === 'string' && p.completionToken.length > 0 && p.completionToken.length <= 128
      ? { completionToken: p.completionToken } : {}),
    sessionId,
    phase: p.phase,
    compactDetail: typeof p.compactDetail === 'string' ? p.compactDetail : '',
    ...(p.summaryFormat === 'plain-text' ? { summaryFormat: 'plain-text' as const } : {}),
    workingPhase: typeof p.workingPhase === 'string' ? p.workingPhase : undefined,
    interactionKind: typeof p.interactionKind === 'string' ? p.interactionKind : undefined,
    attention,
    turnInboxPolicy,
    completionNotification: p.completionNotification === 'pending' || p.completionNotification === 'teammate' || p.completionNotification === 'silent' ? p.completionNotification : undefined,
  };
  let activityMap = activityByDevice.get(deviceId);
  if (!activityMap) {
    activityMap = new Map();
    activityByDevice.set(deviceId, activityMap);
  }
  const current = activityMap.get(sessionId);
  const suppression = suppressedByDevice.get(deviceId)?.get(sessionId);
  if (next.phase === 'running' || next.phase === 'needs-interaction' || !next.attention) {
    clearSuppressionEntry(deviceId, sessionId);
  } else if (suppression) {
    if (isRemoteActivitySuppressed(next, suppression)) {
      next.attention = false;
    } else {
      clearSuppressionEntry(deviceId, sessionId);
    }
  } else if (isSharedTaskPeer(deviceId) && current?.phase === 'completed' && !current.attention &&
      next.phase === 'completed' && (current.completionToken
        ? current.completionToken === next.completionToken
        : sameActivity(current, { ...next, attention: false, completionNotification: current.completionNotification }))) {
    next.attention = false;
  }
  if (current && sameActivity(current, next)) return;
  writeRemoteSessionActivityEntry(sessionId, deviceId, next);
}

/**
 * 该设备镜像里是否还有**需要跟被控端对账**的条目(对账前先看有没有必要拉相位)。
 *
 * 活跃态(running / needs-interaction)要收敛:被控端说不在跑就删。
 * 补出来的未读终态(recovered)也要收敛:它是被控端相位快照补的,被控端那边已读之后
 * 这个绿点 / 红点得被清掉 —— 而清它要靠下一次相位读,没有活跃条目时那次读根本不发。
 * 推送收到的未读终态不在这里:它的清理由被控端那条 attention=false 的收尾包负责。
 */
export function hasRemoteSessionActivityToReconcile(deviceId: string): boolean {
  const activities = activityByDevice.get(deviceId);
  if (!activities) return false;
  for (const activity of activities.values()) {
    if (activity.phase === 'running' || activity.phase === 'needs-interaction') return true;
    if (activity.recovered) return true;
  }
  return false;
}

/** 被控端给的权威相位(与 sessions:activity 推送同一口径)。 */
export interface RemoteHostActivityPhase {
  phase: string;
  attention: boolean;
}

/**
 * 用被控端的权威相位收敛本机的活动镜像:被控端说这条已经不在跑,就把镜像里残留的
 * 「运行中」删掉。
 *
 * 为什么需要(#16374):`sessions:activity` 的收尾帧(phase=completed)是该通道里这个
 * 会话键的**最后一帧**,弱网 / 拥塞下整帧丢失后再没有后继帧补偿(device-link 传输层对
 * 这点有明确注记),而镜像此前只有这一条收敛路径 —— 丢了就永远转圈,没有自愈。
 *
 * 为什么按相位而不是回合时间戳收敛:被控端「插件引擎回答后仍在后台干活」时回合已经结束、
 * 但相位仍是 running(#14938 的口径),按回合时间戳收敛会把那条正当的运行中状态误熄。
 * 相位就是被控端自己侧栏显示运行中的那一口径。
 *
 * 只在**被控端明确报了非活跃相位**时删:被控端没提到的会话(不在活跃列表里 / 老的被控端
 * 没有相位字段)一律不动,宁可多转一会儿也不误熄正在跑的任务。报了我们不认识的相位名
 * (版本错配:更新的被控端可能加了新的相位)同样不动 —— 认不出的相位是证据不足,不是「不在跑」。
 *
 * `pushSeqsAtRequest` 是请求发出前抓的推送序号快照:响应回来时这条会话又来过推送,
 * 说明这份相位快照已经过期(被控端先拍快照、控制端后收到新一轮),不能拿它收敛。
 *
 * `hostActivityBySessionId` 的取值:有相位 → 用它;**在列表里但没有相位**(老被控端)
 * → 没有相位证据,不动镜像;不在列表里 → 缺席,是否算终态看 `absentMeansInactive`。
 *
 * `absentMeansInactive`:被控端回的是**完整的 v2 快照**时,缺席 = 那边已经没有这个
 * 运行时了(回合结束 / 会话关闭 / 主机重启),按终态收敛 —— 这正是 v2 信封的约定
 * (`active-sessions-v2` 明确「只有选择加入的控制端才能把缺席的运行时当成空闲」,
 * 手机端 `setActiveSessionSnapshots` 就是这么用的)。老被控端回的是数组,缺席保持原义
 * (不能当终态),否则会把正在跑的任务误熄。
 *
 * 缺席只清「还在转圈」的残留(running / needs-interaction):未读终态不在缺席时清 ——
 * 未读归属被控端,运行时没了不等于那边已读(被控端收尾时故意保留未读终态快照)。
 */
export function reconcileRemoteSessionActivityWithHostPhase(
  deviceId: string,
  hostActivityBySessionId: ReadonlyMap<string, RemoteHostActivityPhase | undefined>,
  pushSeqsAtRequest?: ReadonlyMap<string, number>,
  absentMeansInactive = false,
): void {
  const activities = activityByDevice.get(deviceId);
  if (!activities) return;
  const currentSeqs = activityPushSeqByDevice.get(deviceId);
  for (const [sessionId, activity] of [...activities]) {
    const host = hostActivityBySessionId.get(sessionId);
    if (host === undefined && !hostActivityBySessionId.has(sessionId)) {
      // 缺席:被控端的完整快照里没有这条会话。
      if (!absentMeansInactive) continue;
      // 请求在飞期间又来过一条推送 → 这份相位快照已过期,不动。
      if (pushSeqsAtRequest && pushSeqsAtRequest.get(sessionId) !== currentSeqs?.get(sessionId)) continue;
      // 只清「还在转圈」的残留。
      // 补出来的未读终态(recovered)也留着 —— 运行时缺席**不等于**被控端那边已读:
      // 被控端收尾(agent 进程关闭 / 临时会话跑完)时会故意保留未读终态快照
      // (handleSessionClosed 的 reason='process-closed' → closeAgentIslandSessionPreservingUnread),
      // 缺席只说明「那边没有这个运行时了」,不是「那边已读」。推送收到的未读终态同理(评审 P2)。
      if (activity.phase === 'running' || activity.phase === 'needs-interaction') {
        removeRemoteSessionActivityEntry(sessionId, deviceId);
      }
      continue;
    }
    // 在列表里但没有相位字段 → 这个被控端报不了相位,没有相位证据,不动镜像。
    if (!host) continue;
    // 认不出的相位名 → 证据不足(版本错配:更新的被控端可能报了我们不认识的相位)。
    // 不能当成「不在跑」把镜像删掉 —— 那会让正在干活的行停止转圈(评审 P2)。
    if (!KNOWN_HOST_PHASES.has(host.phase)) continue;
    // 请求在飞期间又来过一条推送 → 这份相位快照已过期,不动。
    if (pushSeqsAtRequest && pushSeqsAtRequest.get(sessionId) !== currentSeqs?.get(sessionId)) continue;
    const hostActive = host.phase === 'running' || host.phase === 'needs-interaction';
    if (hostActive) {
      if (!activity.recovered) continue;
      writeRemoteSessionActivityEntry(sessionId, deviceId, {
        sessionId,
        phase: host.phase === 'needs-interaction' ? 'needs-interaction' : 'running',
        compactDetail: '',
        attention: host.attention,
      });
      continue;
    }
    const mirrorActive = activity.phase === 'running' || activity.phase === 'needs-interaction';
    if (!mirrorActive) {
      // 镜像里已经是未读终态,被控端说不用再提醒 → 删掉(和收到 attention=false 的收尾包同义)。
      if (!host.attention && activity.attention) removeRemoteSessionActivityEntry(sessionId, deviceId);
      continue;
    }
    if (host.attention && (host.phase === 'completed' || host.phase === 'error')) {
      // 丢掉的正是「未读终态」那一帧:补一条未读终态(绿点 / 红点),别把未读信号一起抹掉。
      // 标上 recovered:被控端那边已读之后,这条要能被下一次对账清掉(评审 P2)。
      writeRemoteSessionActivityEntry(sessionId, deviceId, {
        ...activity,
        phase: host.phase,
        attention: true,
        recovered: true,
        compactDetail: '',
        workingPhase: undefined,
        interactionKind: undefined,
        completionToken: undefined,
      });
      continue;
    }
    removeRemoteSessionActivityEntry(sessionId, deviceId);
  }
}

/** 刚发送时丢掉上一轮 completed/error 镜像。running / needs-interaction 是本轮活档,保留。 */
export function dropStaleRemoteTerminalActivity(
  sessionId: string,
  deviceId: string | null | undefined,
): void {
  const activity = deviceId ? activityByDevice.get(deviceId)?.get(sessionId) : undefined;
  if (!activity) return;
  if (activity.phase !== 'completed' && activity.phase !== 'error') return;
  removeRemoteSessionActivityEntry(sessionId, deviceId);
}

export function removeRemoteSessionActivityEntry(
  sessionId: string,
  deviceId: string | null | undefined,
): void {
  if (!deviceId) return;
  clearSuppressionEntry(deviceId, sessionId);
  const activityMap = activityByDevice.get(deviceId);
  const hadEntry = activityMap?.delete(sessionId) === true;
  if (activityMap?.size === 0) activityByDevice.delete(deviceId);
  activityPushSeqByDevice.get(deviceId)?.delete(sessionId);
  if (!hadEntry) return;
  emit(deviceId, sessionId);
}

export function removeRemoteSessionActivityForDevice(deviceId: string): void {
  suppressedByDevice.delete(deviceId);
  activityPushSeqByDevice.delete(deviceId);
  if (activityByDevice.delete(deviceId)) emit(deviceId);
}

export function clearRemoteSessionActivity(matchesDevice?: (deviceId: string) => boolean): void {
  if (activityByDevice.size === 0 && suppressedByDevice.size === 0 && activityPushSeqByDevice.size === 0) return;
  if (matchesDevice) {
    for (const deviceId of new Set([...activityByDevice.keys(), ...suppressedByDevice.keys()])) {
      if (matchesDevice(deviceId)) removeRemoteSessionActivityForDevice(deviceId);
    }
    for (const deviceId of activityPushSeqByDevice.keys()) {
      if (matchesDevice(deviceId)) activityPushSeqByDevice.delete(deviceId);
    }
    return;
  }
  suppressedByDevice.clear();
  activityByDevice.clear();
  activityPushSeqByDevice.clear();
  emit();
}
