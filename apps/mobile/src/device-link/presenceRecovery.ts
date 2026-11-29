import type { InvokeResultPayload, PresenceSnapshot } from '@cindy/device-link';
export { isPresenceEligibleForRemoteRequest } from '@cindy/maker-shared/device-responsiveness';

type PresenceAvailabilitySnapshot = Pick<PresenceSnapshot, 'deviceId' | 'online' | 'remoteControlEnabled'>;

export interface PresenceAvailabilityUpdate {
  available: boolean;
  recovered: boolean;
}

export interface PresenceAvailabilityEpochs {
  next: number;
  byDevice: Map<string, number>;
}

export function createPresenceAvailabilityEpochs(): PresenceAvailabilityEpochs {
  return { next: 0, byDevice: new Map() };
}

export function markPresenceAvailabilityEpoch(
  epochs: PresenceAvailabilityEpochs,
  deviceId: string,
): void {
  epochs.next += 1;
  epochs.byDevice.set(deviceId, epochs.next);
}

export function capturePresenceAvailabilityEpoch(
  epochs: PresenceAvailabilityEpochs,
  deviceId: string,
): number {
  return epochs.byDevice.get(deviceId) ?? 0;
}

export function isPresenceAvailabilityEpochCurrent(
  epochs: PresenceAvailabilityEpochs,
  deviceId: string,
  capturedEpoch: number,
): boolean {
  return capturePresenceAvailabilityEpoch(epochs, deviceId) === capturedEpoch;
}

export function resetPresenceAvailabilityEpochs(
  epochs: PresenceAvailabilityEpochs,
): void {
  epochs.next = 0;
  epochs.byDevice.clear();
}

export interface PresenceTrackedRequest<T> {
  capturedPresenceEpoch: number;
  capturedResponseEvidenceEpoch: number;
  request: Promise<T>;
  pending: boolean;
}

export function getOrCreatePresenceTrackedRequest<T>(
  inFlight: Map<string, PresenceTrackedRequest<T>>,
  epochs: PresenceAvailabilityEpochs,
  responseEvidenceEpochs: PresenceAvailabilityEpochs,
  deviceId: string,
  createRequest: () => Promise<T>,
  options: {
    /** 成功的 link 在当前 presence / 连接代保持可复用；失败仍立即清除。 */
    retainSuccessful?: boolean;
    /** 重试已失效的 link 时替换已结算缓存；仍复用当前在途请求以保持单飞。 */
    refreshSettled?: boolean;
  } = {},
): PresenceTrackedRequest<T> {
  const existing = inFlight.get(deviceId);
  if (existing && (!options.refreshSettled || existing.pending)) return existing;
  if (existing) inFlight.delete(deviceId);

  const tracked: PresenceTrackedRequest<T> = {
    capturedPresenceEpoch: capturePresenceAvailabilityEpoch(epochs, deviceId),
    capturedResponseEvidenceEpoch: capturePresenceAvailabilityEpoch(
      responseEvidenceEpochs,
      deviceId,
    ),
    request: createRequest(),
    pending: true,
  };
  inFlight.set(deviceId, tracked);
  const cleanup = (): void => {
    tracked.pending = false;
    if (inFlight.get(deviceId) === tracked) inFlight.delete(deviceId);
  };
  if (options.retainSuccessful) {
    void tracked.request.then(
      () => {
        tracked.pending = false;
      },
      cleanup,
    );
  } else {
    void tracked.request.then(cleanup, cleanup);
  }
  return tracked;
}

export interface PresenceWipeTimerEntry {
  timer: ReturnType<typeof setTimeout>;
  deadlineAt: number;
  firstScheduledAt: number;
}

export interface PresenceWipeTimerDeps {
  now(): number;
  setTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
  wipe(deviceId: string): void;
  /** Deferred consumers must claim immediately before wiping, keeping recovery protection alive. */
  deferWipe?(deviceId: string, claim: () => boolean): void;
  isConfirmationInFlight?(deviceId: string): boolean;
}

export const PRESENCE_WIPE_MAX_LIFETIME_MS = 30_000;
const PRESENCE_WIPE_CONFIRMATION_POLL_MS = 1_000;

export function schedulePresenceWipeTimer(
  timers: Map<string, PresenceWipeTimerEntry>,
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
  delayMs: number,
  deps: PresenceWipeTimerDeps,
): void {
  if (timers.has(deviceId)) return;
  const now = deps.now();
  schedulePresenceWipeAt(
    timers,
    availabilityByDevice,
    deviceId,
    now,
    now + delayMs,
    deps,
  );
}

export function extendPresenceWipeTimerFloor(
  timers: Map<string, PresenceWipeTimerEntry>,
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
  minimumDelayMs: number,
  deps: PresenceWipeTimerDeps,
): void {
  const entry = timers.get(deviceId);
  if (!entry) return;
  const minimumDeadlineAt = Math.min(
    deps.now() + minimumDelayMs,
    entry.firstScheduledAt + PRESENCE_WIPE_MAX_LIFETIME_MS,
  );
  if (entry.deadlineAt >= minimumDeadlineAt) return;

  deps.clearTimer(entry.timer);
  schedulePresenceWipeAt(
    timers,
    availabilityByDevice,
    deviceId,
    entry.firstScheduledAt,
    minimumDeadlineAt,
    deps,
  );
}

export function clearPresenceWipeTimer(
  timers: Map<string, PresenceWipeTimerEntry>,
  deviceId: string,
  clearTimer: PresenceWipeTimerDeps['clearTimer'],
): void {
  const entry = timers.get(deviceId);
  if (!entry) return;
  clearTimer(entry.timer);
  timers.delete(deviceId);
}

export function clearPresenceWipeTimers(
  timers: Map<string, PresenceWipeTimerEntry>,
  clearTimer: PresenceWipeTimerDeps['clearTimer'],
): void {
  for (const entry of timers.values()) clearTimer(entry.timer);
  timers.clear();
}

function schedulePresenceWipeAt(
  timers: Map<string, PresenceWipeTimerEntry>,
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
  firstScheduledAt: number,
  deadlineAt: number,
  deps: PresenceWipeTimerDeps,
): void {
  const delayMs = Math.max(0, deadlineAt - deps.now());
  const entry: PresenceWipeTimerEntry = {
    deadlineAt,
    firstScheduledAt,
    timer: deps.setTimer(() => {
      if (timers.get(deviceId) !== entry) return;
      if (deps.isConfirmationInFlight?.(deviceId)) {
        schedulePresenceWipeAt(
          timers,
          availabilityByDevice,
          deviceId,
          firstScheduledAt,
          deps.now() + PRESENCE_WIPE_CONFIRMATION_POLL_MS,
          deps,
        );
        return;
      }
      const claim = (): boolean => {
        if (timers.get(deviceId) !== entry) return false;
        if (deps.isConfirmationInFlight?.(deviceId)) {
          schedulePresenceWipeAt(
            timers, availabilityByDevice, deviceId, firstScheduledAt,
            deps.now() + PRESENCE_WIPE_CONFIRMATION_POLL_MS, deps,
          );
          return false;
        }
        timers.delete(deviceId);
        return shouldWipeUnavailableDeviceMirror(availabilityByDevice, deviceId);
      };
      // Retain the entry until execution, so reconnect can still extend its
      // deadline and clear/replacement can invalidate the queued claim.
      if (deps.deferWipe) deps.deferWipe(deviceId, claim);
      else if (claim()) deps.wipe(deviceId);
    }, delayMs),
  };
  timers.set(deviceId, entry);
}

export function shouldWipeUnavailableDeviceMirror(
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
): boolean {
  // 新连接不会重放全量 presence,因此 reconnect 清掉旧 verdict 后的 unknown
  // 仍需让原宽限计时器按期回收;只有当前代已明确 available 才取消清理。
  return availabilityByDevice.get(deviceId) !== true;
}

export type PresenceUnavailableVerdictKind = 'offline' | 'disabled' | 'presence';

export interface PresenceUnavailableVerdict {
  kind: PresenceUnavailableVerdictKind;
  responseEvidenceEpoch: number;
}

export function isInvokeResultReachabilityEvidence(
  result: InvokeResultPayload,
): boolean {
  return result.ok
    || (
      result.error.code !== 'REMOTE_DISABLED'
      && result.error.code !== 'ACCESS_REVOKED'
    );
}

export function reconcileOfflineVerdictAfterResponse(
  availabilityByDevice: Map<string, boolean>,
  pendingRecoveryDeviceIds: Set<string>,
  verdicts: Map<string, PresenceUnavailableVerdict>,
  deviceId: string,
  currentResponseEvidenceEpoch: number,
): boolean {
  const verdict = verdicts.get(deviceId);
  if (
    verdict?.kind !== 'offline'
    || currentResponseEvidenceEpoch <= verdict.responseEvidenceEpoch
  ) {
    return false;
  }

  // 真实目标应答只推翻 rehydrate 的路由离线推断,回到 unknown 乐观补齐;
  // 显式 disabled verdict 永远不在此清除,只能由权威 presence 恢复。
  availabilityByDevice.delete(deviceId);
  pendingRecoveryDeviceIds.add(deviceId);
  verdicts.delete(deviceId);
  return true;
}

/**
 * 入站帧直接证据(如 transport-timeout link-close):对端能给本机发帧 = relay
 * 此刻能从它路由到本机,availability=false 必为 stale(增量 presence 漏掉了
 * 恢复边,见 resetPresenceAvailabilityForConnection 的背景注释)。
 *
 * 与 reconcileOfflineVerdictAfterResponse 的分工:那条链面向**并发窗口内的
 * 请求回包**(可能早于 verdict 形成,需 epoch 比较且只推翻 offline 推断);
 * 入站帧没有这种时序歧义——帧到达本身就晚于任何既存判定。故 offline(路由
 * 推断)与 presence(可能 stale 的中继广播)判定都直接回到 unknown 乐观补齐;
 * 只有 disabled(被控开关关闭,与可达性无关)仍只能由权威 presence 恢复。
 *
 * 返回是否清除了任何阻断状态(调用方据此决定要不要触发 rehydrate 无关紧要,
 * rehydrate 自带 in-flight 去重,多触发无害)。
 */
export function reconcileAvailabilityAfterInboundFrame(
  availabilityByDevice: Map<string, boolean>,
  pendingRecoveryDeviceIds: Set<string>,
  verdicts: Map<string, PresenceUnavailableVerdict>,
  deviceId: string,
): boolean {
  const verdict = verdicts.get(deviceId);
  if (verdict?.kind === 'disabled') return false;
  let cleared = false;
  if (verdict) {
    verdicts.delete(deviceId);
    cleared = true;
  }
  if (availabilityByDevice.get(deviceId) === false) {
    availabilityByDevice.delete(deviceId);
    pendingRecoveryDeviceIds.add(deviceId);
    cleared = true;
  }
  return cleared;
}

export function resetPresenceAvailabilityForConnection(
  availabilityByDevice: Map<string, boolean>,
  pendingRecoveryDeviceIds: Set<string>,
  belongsToConnection: (deviceId: string) => boolean = () => true,
): string[] {
  // presence-changed 是只发给「当时在线控制端」的增量广播,新连接没有全量重放。
  // 每个连接代际都必须丢弃旧的离线/存在性 verdict,否则后台期间漏掉的恢复事件会让 stale false
  // 永久挡住该设备的 rehydrate;显式 disabled 由调用方跨代保留。上一代明确 unavailable 的设备另存为 pending
  // recovery:当前连接按 unknown 乐观尝试,而它稍后首个 available 快照仍能形成恢复边。
  const unavailableDeviceIds = [...availabilityByDevice.entries()]
    .filter(([deviceId, available]) => belongsToConnection(deviceId) && !available)
    .map(([deviceId]) => deviceId);
  for (const deviceId of unavailableDeviceIds) pendingRecoveryDeviceIds.add(deviceId);
  for (const deviceId of availabilityByDevice.keys()) {
    if (belongsToConnection(deviceId)) availabilityByDevice.delete(deviceId);
  }
  return unavailableDeviceIds;
}

export function updatePresenceAvailability(
  availabilityByDevice: Map<string, boolean>,
  snap: PresenceAvailabilitySnapshot,
  pendingRecoveryDeviceIds?: Set<string>,
): PresenceAvailabilityUpdate {
  const available = snap.online && snap.remoteControlEnabled;
  const wasAvailable = availabilityByDevice.get(snap.deviceId);
  availabilityByDevice.set(snap.deviceId, available);
  const recoveredAcrossConnection = available && pendingRecoveryDeviceIds?.delete(snap.deviceId) === true;
  if (!available) pendingRecoveryDeviceIds?.add(snap.deviceId);
  return {
    available,
    recovered: available && (wasAvailable === false || recoveredAcrossConnection),
  };
}

export interface DevicePresenceMetadata {
  busy: boolean;
  appVersion: string;
  deviceName: string;
}

/**
 * 判断一条 presence 快照是否代表该设备发生了值得重探远端工作区/偏好的可用性变化或重连。
 *
 * 与桌面端 useDeviceLinkReconnectEpoch 保持同一口径：
 * - 设备上下线、远控开关切换、版本升级或在线态下无属性变化的重复 hello（快重启顶替旧连接）
 *   都需要推进逐设备代次；
 * - 初始 REST 名册确认设备本来就在线，或在线设备仅翻转 busy / 改名，不应触发整套工作区重探与缓存清空。
 */
export function shouldAdvanceDeviceAvailabilityEpoch(input: {
  previousAvailable: boolean | undefined;
  nextAvailable: boolean;
  recovered?: boolean;
  source: 'ws' | 'roster' | 'synthetic';
  previousMeta: DevicePresenceMetadata | undefined;
  nextMeta: DevicePresenceMetadata;
}): boolean {
  if (input.recovered) return true;
  if (input.previousAvailable !== input.nextAvailable) {
    if (input.previousAvailable === undefined && input.nextAvailable && input.source === 'roster') {
      return false;
    }
    return true;
  }
  if (!input.nextAvailable || input.source !== 'ws') return false;
  if (!input.previousMeta) return true;
  if (input.previousMeta.appVersion !== input.nextMeta.appVersion) return true;
  const busyChanged = input.previousMeta.busy !== input.nextMeta.busy;
  const nameChanged = input.previousMeta.deviceName !== input.nextMeta.deviceName;
  if (busyChanged !== nameChanged) return false;
  return true;
}
