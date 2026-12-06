/**
 * 设备列表的一轮实时探测:先查各电脑的实时状态,再查电脑版 Cindy 的更新状态。
 *
 * 两批共用同一个 4 路上限(各自内部最多 4 个并发,且先后执行),同一时刻最多 4 个后台请求
 * 占用 Device Link,给发消息、停止等前台操作留出余量。shouldContinue 为 false(页面失焦、
 * 切后台、断线)时不再开始下一批,也不再领取剩余设备。
 */
import { probeMachineStatuses, type MachineStatusInvoker } from './machineStatusStore';
import { probeMobilePeerUpdates } from './peerAppUpdateStore';
import { probeMobileWolProxies, type MobileWolPeerReader } from './wolStore';

export async function probeDeviceListLive(
  invoke: MachineStatusInvoker,
  statusTargets: readonly string[],
  updateTargets: readonly { deviceId: string; observedVersion?: string | null }[],
  options: {
    force?: boolean;
    shouldContinue?: () => boolean;
    wolProxyTargets?: readonly string[];
    readWolPeer?: MobileWolPeerReader;
  } = {},
): Promise<void> {
  const shouldContinue = options.shouldContinue ?? (() => true);
  await probeMachineStatuses(invoke, statusTargets, { force: options.force, shouldContinue });
  if (!shouldContinue()) return;
  await probeMobilePeerUpdates(invoke, updateTargets, { force: options.force, shouldContinue });
  if (!shouldContinue()) return;
  if (options.wolProxyTargets && options.wolProxyTargets.length > 0) {
    await probeMobileWolProxies(invoke, options.wolProxyTargets, {
      force: options.force,
      shouldContinue,
      readPeer: options.readWolPeer,
    });
  }
}
