import { createContext, useContext } from 'react';
import type { MyDevicesCloudSlot } from '@/components/settings/MyDevicesPanel';
import type { useSelfHostedRelayState } from '@/components/settings/RelayServicePanel';
import type { useSshDeviceHosts } from '@/components/settings/SshDeviceHostRow';
import type { RemoteDesktopPermissionsController } from '@/components/settings/useRemoteDesktopPermissions';
import type { RemoteDesktopSettingController } from '@/components/settings/useRemoteDesktopSetting';
import type { CloudComputerEntry } from '@/features/device-link/cloudComputerEntry';
import type { UpdateQueueTarget } from '@/features/remote-connection-v2/updateAll/updateQueueState';
import type { UpdateAll } from '@/features/remote-connection-v2/updateAll/useUpdateAll';
import type { PeerLinksState } from '@/features/remote-connection-v2/usePeerLinks';
import type { PresenceEvent } from '@/features/remote-connection-v2/useRecentPresence';
import type { useRemoteConnectionV2 } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import type { DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import type {
  DeviceLinkIdentityConflict,
  DeviceLinkPeerPathPreference,
  DeviceLinkWolPowerAction,
} from '../../../../shared/deviceLinkIpc';
import type { DeviceIconEditorTarget } from '../DeviceIconEditorDialog';
import type { DeviceStatusModalTab } from '../deviceStatusModalStore';
import type { useDeviceWol } from '../useDeviceWol';
import type { useRemoteDeviceControlState } from '../useRemoteDeviceControlState';
import type { SelfIssue, StatusDevice, StatusEntry, StatusListState, StatusSession, StatusVisitor } from './statusModel';

export interface StatusPage {
  tab: DeviceStatusModalTab;
  deviceId: string | null;
  pane: 'list' | 'detail';
}

export interface StatusShell {
  signedIn: boolean;
  accountKey: string | null;
  freshIds: ReadonlySet<string>;
  s: DeviceLinkSettings;
  relay: ReturnType<typeof useSelfHostedRelayState>;
  relayName: string;
  peerLinks: PeerLinksState;
  recent: readonly PresenceEvent[];
  v2: ReturnType<typeof useRemoteConnectionV2>;
  cloud: MyDevicesCloudSlot | null;
  cloudEntry: CloudComputerEntry | null;
  sshHosts: ReturnType<typeof useSshDeviceHosts>;
  identityConflict: DeviceLinkIdentityConflict | null;
  page: StatusPage;
}

export interface StatusSelf {
  device: DeviceLinkDeviceView | null;
  name: string;
  suffix?: string;
  development: boolean;
  version: string | null;
  issue: SelfIssue | null;
  rejoinable: boolean;
  allowed: boolean;
  permissionGap: boolean;
}

export interface StatusActions {
  select(tab: DeviceStatusModalTab, deviceId?: string): void;
  back(): void;
  leaveFor(path: string): void;
  openDesktop(device: StatusDevice): void;
  openTerminal(device: StatusDevice): void;
  openSettings(deviceId: string): void;
  copyText(text: string): void;
  wake(device: StatusDevice): void;
  lock(device: StatusDevice): void;
  askPower(device: StatusDevice, action: DeviceLinkWolPowerAction): void;
  askDisconnect(device: StatusDevice, session: StatusSession | null): void;
  requestRemove(device: StatusDevice): void;
  rename(deviceId: string, name: string): void;
  editIcon(target: DeviceIconEditorTarget): void;
  setRoute(deviceId: string, preference: DeviceLinkPeerPathPreference): void;
  askUpdate(device: StatusDevice, target: UpdateQueueTarget): void;
  retryUpdate(ids: readonly string[]): void;
  installSelf(): void;
  openPair(): void;
  openCloudPage(): void;
  openReleaseNotes(version: string): void;
  signIn(): void;
}

export interface StatusView extends StatusShell {
  list: StatusListState;
  self: StatusSelf;
  visitors: readonly StatusVisitor[];
  entries: readonly StatusEntry[];
  entryById: ReadonlyMap<string, StatusEntry>;
  wol: ReturnType<typeof useDeviceWol>;
  control: ReturnType<typeof useRemoteDeviceControlState>;
  update: UpdateAll;
  askingUpdateIds: ReadonlySet<string>;
  desktop: RemoteDesktopSettingController;
  permissions: RemoteDesktopPermissionsController;
  actions: StatusActions;
}

const StatusContext = createContext<StatusView | null>(null);

export const StatusProvider = StatusContext.Provider;

export function useStatus(): StatusView {
  const view = useContext(StatusContext);
  if (!view) throw new Error('useStatus needs a StatusProvider');
  return view;
}
