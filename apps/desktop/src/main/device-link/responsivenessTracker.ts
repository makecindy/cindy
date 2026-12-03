/**
 * responsivenessTracker.ts — 桌面控制端「目标设备无响应」熔断的 main 侧接线(可注入依赖,免 Electron 单测)。
 * ---------------------------------------------------------------------------
 * 状态机本体在 @cindy/maker-shared/device-responsiveness(与 mobile 控制端共享):
 * 连续 INVOKE_TIMEOUT 熔断 → 新请求快速失败(DEVICE_UNRESPONSIVE)→ 周期单飞探测
 * (10s 起 ×2 封顶 120s)→ 真实回包自动恢复。
 *
 * 弱网背景(2026-08 实测):控制端 10s 周期对账 + 超时重试链在链路劣化时把请求堆成
 * 风暴(单日 2253 次 sessions:list 等满 30s 超时),而 UI 因 presence 仍在线毫无感知。
 * 门禁收口在 main 的 remoteInvoke / remoteSubscribe:单实例覆盖所有窗口,且能直接
 * 看到原始 DeviceLinkError 码(renderer 只能拿到映射后的 IPC 码)。
 *
 * 与 mobile 接线的一处刻意差异:探测由 main 的周期 tick 主动驱动(probeTick),不依赖
 * 业务流量被动触发——桌面控制端的 reconciler 在熔断 open 时会快速失败,不再产生
 * 可借用的探测流量。
 */
import {
  createDeviceResponsivenessBreaker,
  isPresenceValueEligible,
  type BreakerSendSlot,
  type BreakerSettleOutcome,
} from '@cindy/maker-shared/device-responsiveness';
import {
  DeviceLinkError,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  isProviderSharePeer,
  parseProviderSharePeer,
  shortDeviceRef,
  REMOTE_AGENT_CHANNEL,
  type DeviceLinkErrorCode,
} from '@cindy/device-link';

/**
 * DEVICE_UNRESPONSIVE 尚未收编进 @cindy/device-link 的 DeviceLinkErrorCode 联合
 * (与 mobile 同一口径:零接触共享协议包)。下游分类按字符串匹配(maker-shared 的
 * PERMANENT_REMOTE_ERROR_MARKERS / renderer 的 isTransientRemoteError),不依赖联合类型。
 */
export const DEVICE_UNRESPONSIVE_ERROR_CODE = 'DEVICE_UNRESPONSIVE';

export function createDeviceUnresponsiveError(deviceId: string): DeviceLinkError {
  return new DeviceLinkError(
    DEVICE_UNRESPONSIVE_ERROR_CODE as DeviceLinkErrorCode,
    `target device ${deviceId} is unresponsive (circuit open)`,
  );
}

/**
 * 代表性探测请求:half-open 探测必须穿过被控端 runInvoke → dispatchLocalInvoke →
 * local-db 读路径才算数(subscribe / unsubscribe / link-accept 在被控端 dispatch 里
 * 于 runInvoke 之前特判应答,IPC/DB 卡死时它们照常回包,不能作恢复证据)。
 * sessions:list limit=1 是最便宜的真实 DB 读;探测刻意不加载全部置顶会话,
 * 只验证远端 DB / IPC 是否恢复。
 */
export const DEVICE_RESPONSIVENESS_PROBE_CHANNEL = 'local-db:sessions:list';

export function buildDeviceResponsivenessProbeArgs(): unknown[] {
  return [1, 'all', { includePinned: false }];
}

/** Shared provider peers cannot enumerate the owner's database. A live Agent
 * caps request checks the authorized service, never a metadata cache or a new grant. */
export function deviceResponsivenessProbe(deviceId: string): { channel: string; args: unknown[] } {
  return isProviderSharePeer(deviceId) ? { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] }
    : { channel: DEVICE_RESPONSIVENESS_PROBE_CHANNEL, args: buildDeviceResponsivenessProbeArgs() };
}

export interface DeviceResponsivenessProbeEligibility {
  relayOnline: boolean;
  ownsRelay: boolean;
  presenceAvailable: boolean | undefined;
  revoked: boolean;
  locallyDisabled: boolean;
}

/**
 * Desktop half-open probe gate. Unknown presence is intentionally eligible:
 * presence is delta-only and is cleared on every relay generation, so requiring
 * an explicit `true` would permanently lock an already-open breaker when the
 * peer stays online and therefore emits no new presence edge.
 *
 * This does not release ordinary traffic. probeTick has already applied breaker
 * backoff and single-flight before consulting this predicate.
 */
export function isDeviceResponsivenessProbeEligible(
  input: DeviceResponsivenessProbeEligibility,
): boolean {
  return input.relayOnline
    && input.ownsRelay
    && isPresenceValueEligible(input.presenceAvailable)
    && !input.revoked
    && !input.locallyDisabled;
}

/**
 * Only an active share owner (which has durable membership authority and no
 * ordinary presence online edge) or a delegated executor with an active direct
 * task/recovery probe may be probed while its breaker is open. Probing an
 * unleased delegated executor repeats futile link-open refusals until the
 * 30-minute relay route expires.
 */
export function isProviderShareHostProbeEligible(
  deviceId: string,
  deps: {
    findActiveShare(shareId: string): { status: string; hostDeviceId: string } | null;
    hasActiveDirectTarget(target: string): boolean;
  },
): boolean {
  const peer = parseProviderSharePeer(deviceId);
  if (!peer || peer.role !== 'host') return false;
  const share = deps.findActiveShare(peer.shareId);
  if (!share || share.status !== 'active') return false;
  return share.hostDeviceId === peer.deviceId || deps.hasActiveDirectTarget(deviceId);
}

/**
 * 被控端 dispatch 在进入 dispatchLocalInvoke(IPC/DB 路径)之前特判应答的通道:
 * 它们的成功只证明对端进程与 device-link 服务活着,不证明 IPC/DB 子系统健康,
 * 统一按不定论收尾(与 mobile 同语义;desktop 额外把 subscribe / unsubscribe 也
 * 列入——它们同样是 pre-runInvoke 特判应答的控制帧)。超时分类不受影响。
 */
/**
 * openLink 的熔断观测名(本地观测标签,不是 wire channel,也刻意**不复用**
 * DEVICE_LINK_INVOKE.OPEN_LINK——那是 renderer↔main 的 IPC channel 名,两个体系
 * 语义无关,同值纯属撞名;用 observe: 命名空间隔开,避免误导成 IPC 常量漂移):
 * link-accept 在被控端 dispatch 于 runInvoke 之前特判应答,IPC/DB 卡死时照常
 * 回包——成功必须记不定论,不作关熔断的恢复证据(mobile sendOpenLink 同语义,
 * 那边的事故形态正是凭 link-accept 关熔断后立刻放进订阅+快照突发,3 次超时
 * 再 open,周期性风暴)。
 */
export const OPEN_LINK_OBSERVATION_CHANNEL = 'device-link:observe:open-link';


export const BREAKER_NEUTRAL_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
  'device-link:media:fetch',
  'device-link:voice:call',
  'device-link:voice:credential-sync',
  'device-link:voice:dictionary-learning',
  'device-link:voice:transcribe',
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  OPEN_LINK_OBSERVATION_CHANNEL,
]);

/**
 * Renderer 启动或打开草稿时会并发查询这些只读信息。一次链路抖动导致整批超时只应
 * 贡献一次 strike；其它通道仍按独立请求计数，避免把无关的重叠故障吞成一批。
 */
const BOOTSTRAP_FAN_OUT_CHANNELS: ReadonlySet<string> = new Set([
  'maker:get-capabilities',
  'maker:provider:list',
  'maker:git-safety:get',
  'maker:list-agent-skills',
  'maker:scan-at-resources',
]);
const BOOTSTRAP_FAN_OUT_COHORT_WINDOW_MS = 250;
/**
 * 对端正在持续向本机回传业务分片/推送(慢网大回包堵在队头)时,单笔请求超时不立即累计无响应熔断;
 * 上限 90s 防止对端单向刷推送而 IPC/DB 永久卡死时永远不熔断。
 */
export const PEER_ACTIVE_DELIVERY_PATIENCE_MS = 90_000;

/**
 * 「该失败已被某个熔断观测席位结算」的本地标记(与 DeviceLinkError.inFlight 同
 * 模式:错误对象上的进程内旁路字段,不进 wire)。openLink 的 in-flight 复用会让
 * 同一个物理请求的失败冒泡进多个 guard(发起者的观测 + 加入者的业务 guard),
 * 不打标记就双记 strike,三批阈值退化(review P2 ×2 收敛检查点:标记是「单次
 * 物理失败恰好结算一次」不变量的唯一判据,所有 guard 共用)。
 */
const BREAKER_OBSERVED_MARKER = Symbol.for('cindy.deviceLink.breakerObserved');

export function markBreakerObserved(err: unknown): void {
  if (err instanceof Error) {
    (err as Error & { [BREAKER_OBSERVED_MARKER]?: true })[BREAKER_OBSERVED_MARKER] = true;
  }
}

export function isBreakerObservedError(err: unknown): boolean {
  return err instanceof Error
    && (err as Error & { [BREAKER_OBSERVED_MARKER]?: true })[BREAKER_OBSERVED_MARKER] === true;
}

/**
 * 失败 → 熔断信号:仅 INVOKE_TIMEOUT(等满超时无回包)计失败;**终态 relay 应答**
 * (DEVICE_OFFLINE / REMOTE_DISABLED / VERSION_MISMATCH)是「链路在明确应答」的
 * 回包证据(responded),但不是设备恢复证据——「无响应」语义只对无回包成立,relay 已给出终态时应
 * 让位给对应的终态 UI;presence 未及时翻转的竞态下,若归不定论,熔断 open 后的
 * 周期探测收到同类终态也永远关不上(review P2)。对**任何** channel(含嵌套
 * openLink 冒泡到外层业务 channel 的失败)统一适用,失败来源无需特判。
 * NOT_CONNECTED / 发送前本地中止是本机链路问题,不定论。纯函数,便于单测。
 */
export function classifyDeviceSendFailure(error: unknown): BreakerSettleOutcome {
  if (!(error instanceof DeviceLinkError)) return 'inconclusive';
  if (error.code === 'INVOKE_TIMEOUT') return 'timeout';
  if (
    error.code === 'DEVICE_OFFLINE'
    || error.code === 'REMOTE_DISABLED'
    || error.code === 'VERSION_MISMATCH'
    || error.code === 'ACCESS_REVOKED'
  ) {
    return 'responded';
  }
  return 'inconclusive';
}

/**
 * 成功 → 熔断信号:持有探测席位时只有代表性探测通道的回包才允许关熔断(普通 IPC
 * handler 里有大量纯内存实现,DB 卡死时照常应答);闭合态按通道分类,dispatch
 * 特判通道不定论,其余为真实恢复证据。
 */
export function classifyDeviceSendSuccess(channel: string, wasProbe = false): BreakerSettleOutcome {
  if (wasProbe) return channel === DEVICE_RESPONSIVENESS_PROBE_CHANNEL || channel === REMOTE_AGENT_CHANNEL
    ? 'responded' : 'inconclusive';
  return BREAKER_NEUTRAL_INVOKE_CHANNELS.has(channel) ? 'inconclusive' : 'responded';
}

interface TrackerLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  debug(...args: unknown[]): void;
}

export interface ResponsivenessTrackerDeps {
  /**
   * 探测请求的发送函数(绕开 guardInvoke 的外层门禁,由 probeTick 内部经 acquire
   * 拿到探测席位后调用;实现方直接走 client.invoke,不要再套 remoteInvoke)。
   */
  probeInvoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
  /** State changes always update UI; recovered is false for cleanup or terminal relay replies. */
  onUnresponsiveChanged(deviceId: string, unresponsive: boolean, recovered: boolean): void;
  /** 探测前置条件:本实例持有 relay、链路 online、目标设备 presence 可用。 */
  isProbeEligible(deviceId: string): boolean;
  /** 首次业务超时后的 peer 级恢复；由 Desktop 接入 openRemoteLink 去重。 */
  recoverLink?: (deviceId: string) => Promise<unknown>;
  /** Verify shared relay activity before attributing a timeout to one device. */
  confirmRelayForTimeout?: (deviceId: string) => boolean;
  /** True when the target peer actively delivered business payload bytes during this request's window. */
  isPeerDeliveringTraffic?: (deviceId: string, elapsedMs: number) => boolean;
  /** True when a better authenticated transport (e.g. an Agent-Net session) is ready to take over on recovery. */
  canUpgradeLink?: (deviceId: string) => boolean;
  /** 时钟注入(测试用;默认 Date.now)。 */
  now?: () => number;
  log?: TrackerLogger;
}

export interface DeviceResponsivenessTracker {
  /**
   * 发送门禁 + 收尾上报,包住一次对目标设备的隧道请求:
   * 熔断 open 且无探测窗口 → 立即抛 DEVICE_UNRESPONSIVE(不占管道、不等超时);
   * 否则执行 run 并按结果 settle(超时计失败,真实回包按通道分类)。
   */
  guardInvoke<T>(
    deviceId: string,
    channel: string,
    run: () => Promise<T>,
    cohort?: number,
  ): Promise<T>;
  /** 周期探测 tick:对每个熔断 open、探测窗口已到且前置条件满足的设备发一发单飞探测。 */
  probeTick(): void;
  /** 按需单飞探测:若目标熔断 open、退避已到期且满足探活门禁,完成一次受控探活并结算熔断;复用在途探测。 */
  probeDevice(deviceId: string): Promise<void>;
  isUnresponsive(deviceId: string): boolean;
  getUnresponsiveDeviceIds(): string[];
  /** 撤权 / presence 不可用等「响应性已无意义」的场景:清单个设备并作废其在途结果。 */
  clearDevice(deviceId: string): void;
  /** 登出 / 失去持有权:清空全部状态(open 中的设备会触发 onUnresponsiveChanged(false))。 */
  resetAll(): void;
}

export function createResponsivenessTracker(
  deps: ResponsivenessTrackerDeps,
): DeviceResponsivenessTracker {
  const log = deps.log ?? { info: () => {}, warn: () => {}, debug: () => {} };
  const now = deps.now ?? Date.now;
  const unresponsive = new Set<string>();
  const linkRecoveryInFlight = new Map<string, Promise<unknown>>();
  const probeInFlight = new Map<string, Promise<void>>();
  const bootstrapFanOutCohorts = new Map<string, { cohort: number; expiresAt: number }>();
  const lifecycleEpochs = new Map<string, number>();
  const activeDeliverySince = new Map<string, number>();
  // Only a successful response permits recovery work. Clearing state or a relay
  // offline/revoked reply must close the breaker without replaying subscriptions.
  let recoveryEvidence = false;
  const breaker = createDeviceResponsivenessBreaker({
    now,
    onOpenChanged: (deviceId, open) => {
      if (open) unresponsive.add(deviceId);
      else unresponsive.delete(deviceId);
      log.info(
        `device ${shortDeviceRef(deviceId)} responsiveness circuit ${open ? 'opened' : 'closed'}`,
      );
      deps.onUnresponsiveChanged(deviceId, open, !open && recoveryEvidence);
    },
  });

  const settle = (
    deviceId: string,
    slot: BreakerSendSlot,
    outcome: BreakerSettleOutcome,
    responded = true,
  ): void => {
    recoveryEvidence = responded && outcome === 'responded';
    try {
      breaker.settle(deviceId, slot, outcome);
    } finally {
      recoveryEvidence = false;
    }
  };

  const triggerLinkRecovery = (deviceId: string): void => {
    if (!deps.recoverLink || linkRecoveryInFlight.has(deviceId)) return;
    let recovery: Promise<unknown>;
    try {
      recovery = Promise.resolve(deps.recoverLink(deviceId));
    } catch (recoveryErr) {
      recovery = Promise.reject(recoveryErr);
    }
    linkRecoveryInFlight.set(deviceId, recovery);
    void recovery.then(
      () => {
        if (linkRecoveryInFlight.get(deviceId) === recovery) linkRecoveryInFlight.delete(deviceId);
      },
      (recoveryErr) => {
        if (linkRecoveryInFlight.get(deviceId) === recovery) linkRecoveryInFlight.delete(deviceId);
        log.debug(`peer link recovery failed for ${shortDeviceRef(deviceId)}`, recoveryErr);
      },
    );
  };

  const selectCohort = (deviceId: string, channel: string, cohortOverride?: number): number => {
    if (cohortOverride !== undefined) return cohortOverride;
    if (!BOOTSTRAP_FAN_OUT_CHANNELS.has(channel)) return breaker.createCohort(deviceId);

    const at = now();
    const current = bootstrapFanOutCohorts.get(deviceId);
    if (current && at < current.expiresAt) return current.cohort;

    const cohort = breaker.createCohort(deviceId);
    bootstrapFanOutCohorts.set(deviceId, {
      cohort,
      expiresAt: at + BOOTSTRAP_FAN_OUT_COHORT_WINDOW_MS,
    });
    return cohort;
  };

  const shouldExcuseTimeoutForActiveDelivery = (deviceId: string, startedAt: number): boolean => {
    const at = now();
    const elapsedMs = Math.max(0, at - startedAt);
    if (deps.isPeerDeliveringTraffic?.(deviceId, elapsedMs) !== true) {
      activeDeliverySince.delete(deviceId);
      return false;
    }
    const since = activeDeliverySince.get(deviceId) ?? at;
    if (!activeDeliverySince.has(deviceId)) activeDeliverySince.set(deviceId, since);
    return at - since <= PEER_ACTIVE_DELIVERY_PATIENCE_MS;
  };

  const guardInvoke = async <T>(
    deviceId: string,
    channel: string,
    run: () => Promise<T>,
    cohortOverride?: number,
  ): Promise<T> => {
    const lifecycleEpoch = lifecycleEpochs.get(deviceId) ?? 0;
    lifecycleEpochs.set(deviceId, lifecycleEpoch);
    const cohort = selectCohort(deviceId, channel, cohortOverride);
    const slot = breaker.acquire(deviceId, cohort, { allowProbe: false });
    if (slot.decision === 'reject') throw createDeviceUnresponsiveError(deviceId);
    const wasProbe = slot.decision === 'probe';
    const startedAt = now();
    try {
      const result = await run();
      const classified = classifyDeviceSendSuccess(channel, wasProbe);
      if (classified === 'responded') activeDeliverySince.delete(deviceId);
      settle(deviceId, slot, classified);
      return result;
    } catch (err) {
      // 结算所有权(收敛检查点不变量 A):同一个错误对象只允许第一个 settle 的
      // guard 按真实分类记账,之后立刻打标;openLink in-flight 复用会让同一物理
      // 失败冒泡进任意多个 guard(observed 发起 + 业务加入者、或多个 unobserved
      // 业务加入者,跨 cohort 窗口时不同批),后续 guard 一律不定论——
      // 「单次物理失败恰好结算一次」由结算方原子地声明,与发起方形态无关。
      // 探测席位上非探测通道的失败同样不定论(与成功侧分类对称)。
      const classified = classifyDeviceSendFailure(err);
      const sameLifecycle = lifecycleEpochs.get(deviceId) === lifecycleEpoch;
      const excusedByActiveDelivery =
        classified === 'timeout'
        && sameLifecycle
        && deps.confirmRelayForTimeout?.(deviceId) !== false
        && shouldExcuseTimeoutForActiveDelivery(deviceId, startedAt);
      const outcome =
        isBreakerObservedError(err)
        || (wasProbe && channel !== DEVICE_RESPONSIVENESS_PROBE_CHANNEL)
        || (classified === 'timeout' && (
          !sameLifecycle
          || deps.confirmRelayForTimeout?.(deviceId) === false
          || excusedByActiveDelivery
        ))
          ? 'inconclusive'
          : classified;
      markBreakerObserved(err);
      settle(deviceId, slot, outcome, false);
      if (sameLifecycle && (outcome === 'timeout' || (excusedByActiveDelivery && deps.canUpgradeLink?.(deviceId) === true)))
        triggerLinkRecovery(deviceId);
      throw err;
    }
  };

  const probeDevice = (deviceId: string): Promise<void> => {
    const existing = probeInFlight.get(deviceId);
    if (existing) return existing;
    if (!unresponsive.has(deviceId)) return Promise.resolve();
    const lifecycleEpoch = lifecycleEpochs.get(deviceId) ?? 0;
    lifecycleEpochs.set(deviceId, lifecycleEpoch);
    if (!breaker.probeDue(deviceId)) return Promise.resolve();
    if (!deps.isProbeEligible(deviceId)) return Promise.resolve();
    log.debug(`probing unresponsive device ${shortDeviceRef(deviceId)}`);
    const slot = breaker.acquire(deviceId, breaker.createCohort(deviceId), {
      allowProbe: true,
    });
    if (slot.decision !== 'probe') return Promise.resolve();
    const probeStartedAt = now();
    let probePromise: Promise<unknown>;
    try {
      const probe = deviceResponsivenessProbe(deviceId);
      probePromise = deps.probeInvoke(
        deviceId,
        probe.channel,
        probe.args,
      );
    } catch (err) {
      probePromise = Promise.reject(err);
    }
    const settled = Promise.resolve(probePromise).then(
      () => {
        if (probeInFlight.get(deviceId) === settled) probeInFlight.delete(deviceId);
        activeDeliverySince.delete(deviceId);
        settle(
          deviceId,
          slot,
          classifyDeviceSendSuccess(DEVICE_RESPONSIVENESS_PROBE_CHANNEL, true),
        );
      },
      (err) => {
        if (probeInFlight.get(deviceId) === settled) probeInFlight.delete(deviceId);
        const classified = classifyDeviceSendFailure(err);
        const sameLifecycle = lifecycleEpochs.get(deviceId) === lifecycleEpoch;
        const excusedByActiveDelivery =
          classified === 'timeout'
          && sameLifecycle
          && deps.confirmRelayForTimeout?.(deviceId) !== false
          && shouldExcuseTimeoutForActiveDelivery(deviceId, probeStartedAt);
        const outcome = classified === 'timeout' && (
          !sameLifecycle
          || deps.confirmRelayForTimeout?.(deviceId) === false
          || excusedByActiveDelivery
        )
          ? 'inconclusive' : classified;
        settle(deviceId, slot, outcome, false);
        // 探测是 open 后唯一会真正穿过 peer link 的流量。若它仍等满超时，
        // 继续按单-peer 半径重开 link；clear/reset 已翻代时 breaker 会先关闭。
        if (
          sameLifecycle &&
          breaker.isOpen(deviceId) &&
          (outcome === 'timeout' || (excusedByActiveDelivery && deps.canUpgradeLink?.(deviceId) === true))
        ) {
          triggerLinkRecovery(deviceId);
        }
        log.debug(`responsiveness probe failed for ${shortDeviceRef(deviceId)}`, err);
      },
    );
    probeInFlight.set(deviceId, settled);
    return settled;
  };

  const probeTick = (): void => {
    for (const deviceId of [...unresponsive]) {
      void probeDevice(deviceId);
    }
  };

  return {
    guardInvoke,
    probeTick,
    probeDevice,
    isUnresponsive: (deviceId) => unresponsive.has(deviceId),
    getUnresponsiveDeviceIds: () => [...unresponsive],
    clearDevice: (deviceId) => {
      lifecycleEpochs.set(deviceId, (lifecycleEpochs.get(deviceId) ?? 0) + 1);
      linkRecoveryInFlight.delete(deviceId);
      probeInFlight.delete(deviceId);
      bootstrapFanOutCohorts.delete(deviceId);
      activeDeliverySince.delete(deviceId);
      breaker.clear(deviceId);
    },
    resetAll: () => {
      for (const [deviceId, epoch] of lifecycleEpochs) lifecycleEpochs.set(deviceId, epoch + 1);
      linkRecoveryInFlight.clear();
      probeInFlight.clear();
      bootstrapFanOutCohorts.clear();
      activeDeliverySince.clear();
      breaker.resetAll();
    },
  };
}
