import type { MakerVendor } from '@/lib/ccAgent.types';
import type { AgentKind } from '@/hooks/useAgentCapabilities';

/**
 * 「到另一台电脑新建任务」时，引擎跟随那台电脑自己的新建任务选择。
 *
 * 远程草稿的模型、权限按被控端在**当前引擎**下记住的值播种；引擎却是控制端草稿共用的
 * vendor。控制端从没设过引擎(例如新装的电脑默认 Pi)时，远程草稿就会拿到被控端 Pi 那格
 * 的旧选择，和被控端自己新建任务时看到的完全不同。所以进入远程目标、拿到被控端的
 * selectedAgentKind 后切到同一引擎。
 *
 * 引擎和模型一样按电脑记：对着另一台电脑做的选择(包括手动换引擎、在那台目录里选模型)
 * 写回那台电脑自己的新建默认值，不改本机的。回到本机时一律切回进入远程目标前本机的引擎，
 * 本机落盘与偏好镜像在此期间也始终保留本机原值；换到另一台远程电脑时按那台的选择重新跟随。
 *
 * 状态放模块级而不是组件 ref：发送后草稿页会卸载，回到本机往往发生在下一次挂载。
 * 远程目标本身不跨重启持久化，这份记录也不需要。
 */
interface FollowEntry {
  ownerId: string | null;
  deviceId: string;
  /** 进入远程目标前本机草稿的引擎，回到本机时还原。 */
  localVendor: MakerVendor;
  /** 进入这台电脑时的引擎；拿到默认值前用户换过引擎就不再自动切。 */
  vendorAtEntry: MakerVendor;
  /** 已经生效的自动切到的引擎；null = 没切过。 */
  followedVendor: MakerVendor | null;
  /** 刚发出、等待下一帧草稿 vendor 提交的自动切换目标（避免 StrictMode 双调误判为手动改选）。 */
  pendingFollowedVendor: MakerVendor | null;
  manuallySelected: boolean;
  settled: boolean;
}

let entry: FollowEntry | null = null;

function vendorForAgentKind(kind: AgentKind): MakerVendor {
  return kind === 'claude-code' ? 'cc' : kind;
}

function sameEngine(vendor: MakerVendor, kind: AgentKind): boolean {
  // orca 是 Claude Code 上的协同形态，与 cc 同一引擎。
  return vendorForAgentKind(kind) === (vendor === 'orca' ? 'cc' : vendor);
}

/**
 * 每次草稿目标、引擎或被控端默认值变化时调用；返回需要切到的引擎，null 表示不动。
 * 调用方只在返回非空时 switchVendor(系统切换，不标记用户自定义)。
 */
export function nextRemoteDraftEngine(args: {
  ownerId: string | null;
  /** 当前远程目标；null = 本机草稿。 */
  deviceId: string | null;
  currentVendor: MakerVendor;
  /** 本次请求/推送已确认默认值；旧缓存不算就绪，旧端无字段仍算确认。 */
  defaultsReady: boolean;
  selectedAgentKind: AgentKind | undefined;
  /** 上一次访问该设备缓存的引擎：在本次确认到达前用于预切减少二次往返，但不提前结算。 */
  cachedSelectedAgentKind?: AgentKind;
}): MakerVendor | null {
  const { ownerId, deviceId, currentVendor } = args;
  if (entry && entry.ownerId !== ownerId) entry = null;

  if (!deviceId) {
    const leaving = entry;
    entry = null;
    // 期间的引擎选择属于那台电脑(已写回那台的新建默认值)，本机恢复自己的引擎。
    return leaving && leaving.localVendor !== currentVendor ? leaving.localVendor : null;
  }

  if (!entry || entry.deviceId !== deviceId) {
    const previous = entry;
    const previousFollowed = previous?.followedVendor ?? previous?.pendingFollowedVendor ?? null;
    const stillFollowed = previousFollowed != null && previousFollowed === currentVendor;
    entry = {
      ownerId,
      deviceId,
      // 远程 A → 远程 B：本机引擎仍是最初离开本机时的那个，不被 A 上的选择改写。
      localVendor: previous ? previous.localVendor : currentVendor,
      vendorAtEntry: currentVendor,
      followedVendor: stillFollowed ? previousFollowed : null,
      pendingFollowedVendor: null,
      manuallySelected: false,
      settled: false,
    };
  }

  if (entry.manuallySelected) return null;

  if (entry.pendingFollowedVendor !== null && currentVendor === entry.pendingFollowedVendor) {
    entry.followedVendor = entry.pendingFollowedVendor;
    entry.pendingFollowedVendor = null;
  }

  if (entry.settled) return entry.pendingFollowedVendor;

  const expectedVendor = entry.followedVendor ?? entry.vendorAtEntry;
  if (currentVendor !== expectedVendor) {
    // 还没等到系统预切提交，用户就自己切到了别的引擎（或预切已生效后用户手动改选）：
    // 立刻记为手动选择并结束自动跟随。
    entry.pendingFollowedVendor = null;
    entry.manuallySelected = true;
    entry.settled = true;
    return null;
  }

  if (!args.defaultsReady) {
    if (entry.pendingFollowedVendor !== null) {
      return entry.pendingFollowedVendor;
    }
    // 尚未拿到本次确认前，如果上次访问这台设备已缓存了其默认引擎，先预切过去，
    // 避免先拿控制端旧引擎发一轮隧道请求并闪现旧模型；但不置 settled，本次确认若换了引擎仍会跟过去。
    if (args.cachedSelectedAgentKind && !sameEngine(currentVendor, args.cachedSelectedAgentKind)) {
      const next = vendorForAgentKind(args.cachedSelectedAgentKind);
      entry.pendingFollowedVendor = next;
      return next;
    }
    return null;
  }

  entry.settled = true;
  const target = args.selectedAgentKind;
  const next = target
    ? (sameEngine(currentVendor, target) ? currentVendor : vendorForAgentKind(target))
    : entry.vendorAtEntry;
  if (next === currentVendor && entry.pendingFollowedVendor === null) return null;
  entry.pendingFollowedVendor = next;
  return next;
}

/** 当前远程设备是否由用户手动切换过引擎（手动切过则不再自动跟随或抑制该引擎缓存）。 */
export function isRemoteDraftEngineManuallySelected(
  ownerId: string | null,
  deviceId: string | null | undefined,
): boolean {
  return Boolean(deviceId && entry && entry.ownerId === ownerId && entry.deviceId === deviceId && entry.manuallySelected);
}

/** 当前远程设备是否已完成本次自动引擎跟随（已确认或用户已手动选择）。 */
export function isRemoteDraftEngineFollowSettled(
  ownerId: string | null,
  deviceId: string | null | undefined,
): boolean {
  return Boolean(
    deviceId &&
    entry &&
    entry.ownerId === ownerId &&
    entry.deviceId === deviceId &&
    (entry.settled || entry.manuallySelected),
  );
}

/** 手动选择是事件，即使切回自动跟随值也不能恢复自动资格。 */
export function markRemoteDraftEngineManuallySelected(): void {
  if (entry) entry.manuallySelected = true;
}

/** 对着远程电脑时的引擎只影响当前窗口；本机偏好镜像和落盘始终使用本机原来的引擎。 */
export function persistedDraftVendor(ownerId: string | null, current: MakerVendor): MakerVendor {
  return entry?.ownerId === ownerId ? entry.localVendor : current;
}

/**
 * 有控制端改了本机的新建默认引擎，而当前窗口可能正对着另一台电脑：只更新回到本机时要
 * 还原的引擎，当前窗口保持那台电脑的引擎。
 */
export function vendorAfterRemotePreferenceWrite(
  ownerId: string | null,
  selected: MakerVendor,
  current: MakerVendor,
): MakerVendor {
  if (entry?.ownerId === ownerId) {
    entry.localVendor = selected;
    return current;
  }
  return selected;
}

export function resetRemoteDraftEngineFollow(): void {
  entry = null;
}
