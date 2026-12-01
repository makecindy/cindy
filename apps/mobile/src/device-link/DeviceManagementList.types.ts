import type { DeviceView } from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';
import type { MachineStatusEntry } from './machineStatusStore';
import type { PeerUpdateConfirmTarget, PeerUpdateEntry } from './peerAppUpdateStore';

export interface DeviceManagementListProps {
  rows: DeviceListItem<DeviceView>[];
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
}
