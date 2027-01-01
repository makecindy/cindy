import type { DeviceView } from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';
import type { DeviceConnectionReadings } from './deviceManagementConnection';
import type { MachineStatusEntry } from './machineStatusStore';
import type { PeerUpdateConfirmTarget, PeerUpdateEntry } from './peerAppUpdateStore';
import type { MobileRemoteDesktopSessionEntry } from './remoteDesktopSessionStore';
import type { MobileWolTargetInfo } from './wolStore';

export interface DeviceManagementListProps {
  rows: DeviceListItem<DeviceView>[];
  connections?: DeviceConnectionReadings;
  appNotRunningDeviceIds?: ReadonlySet<string>;
  busy: boolean;
  onOpen(device: DeviceView): void;
  onRename(device: DeviceView): void;
  onDelete(device: DeviceView): void;
  onRefresh(): Promise<void>;
  liveStatuses?: ReadonlyMap<string, MachineStatusEntry>;
  remoteDesktopSessions?: ReadonlyMap<string, MobileRemoteDesktopSessionEntry>;
  peerUpdates?: ReadonlyMap<string, PeerUpdateEntry>;
  onRequestPeerUpdate?(target: PeerUpdateConfirmTarget): void;
  peerUpdateSubmittingDeviceId?: string | null;
  wolTargets?: ReadonlyMap<string, MobileWolTargetInfo>;
  onRequestWolWake?(device: DeviceView, proxyDeviceIds: readonly string[]): void;
}
