import type { DeviceView } from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';
import type { DeviceConnectionReadings } from './deviceManagementConnection';
import type { MachineStatusEntry } from './machineStatusStore';
import type { PeerUpdateConfirmTarget, PeerUpdateEntry } from './peerAppUpdateStore';
import type { MobileWolTargetInfo } from './wolStore';

export interface DeviceManagementListProps {
  rows: DeviceListItem<DeviceView>[];
  connections?: DeviceConnectionReadings;
  busy: boolean;
  onOpen(device: DeviceView): void;
  onRename(device: DeviceView): void;
  onDelete(device: DeviceView): void;
  /** 下拉刷新;Promise 在本次刷新结束(成功或失败)后 resolve。 */
  onRefresh(): Promise<void>;
  /** 各在线电脑的实时负载状态(可选,未传时保持静态状态展示)。 */
  liveStatuses?: ReadonlyMap<string, MachineStatusEntry>;
  /** 各在线电脑的 Cindy 远程更新探测状态(可选)。 */
  peerUpdates?: ReadonlyMap<string, PeerUpdateEntry>;
  /** 在列表行直接点击更新徽标时触发二次确认弹窗。 */
  onRequestPeerUpdate?(target: PeerUpdateConfirmTarget): void;
  /**
   * 已确认、正在等待目标电脑接受更新的设备。iOS 用系统弹窗确认后弹窗即关闭,
   * 列表行在这段等待里直接显示「更新中」,避免界面看起来没有响应。
   */
  peerUpdateSubmittingDeviceId?: string | null;
  /** 各离线电脑的同局域网 WOL 远程唤醒可用性与状态(可选)。 */
  wolTargets?: ReadonlyMap<string, MobileWolTargetInfo>;
  /** 点击离线电脑行的「远程唤醒」入口时触发。 */
  onRequestWolWake?(device: DeviceView, proxyDeviceIds: readonly string[]): void;
}
