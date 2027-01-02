import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  isRemoteDeviceMarkedDisconnected,
  remoteProjectsStore,
  useRemoteBootstrapFailedDeviceIds,
  useRemoteBootstrapLoadingDeviceIds,
  useRemoteDevices,
  type RemoteDeviceSummary,
} from './remoteProjectsStore';
import type { ListStatusFilter } from '@/lib/sessionService';
import type { TaskRead } from './remoteTaskReads';
import { revokedDevicesStore } from './revokedDevicesStore';
import {
  readDeviceLinkDeviceList,
  readDeviceLinkDeviceListSettled,
  readRegisteredDeviceIds,
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListSettled,
  useRegisteredDeviceIds,
} from './useDeviceLinkDeviceList';
import { buildSwitcherDevices, selectableDeviceIds, type SwitcherDevice } from './switcherDevices';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  getSelectedMachineId,
  normalizeSelectedMachineId,
  setSelectedMachineId,
  toggleMachineSelection,
  useSelectedMachineId,
  type MachineSelection,
} from './selectedMachineStore';

export interface SelectedMachinePlaceholderInput {
  rawSelection: MachineSelection;
  devices: readonly SwitcherDevice[];
  syncedDevices: readonly RemoteDeviceSummary[];
  bootstrapFailedDeviceIds: ReadonlySet<string>;
}

export interface RemoteSessionBootstrapLoadingInput {
  selectedMachineId: MachineSelection;
  deviceListSettled: boolean;
  devices: readonly SwitcherDevice[];
  syncedDevices: readonly RemoteDeviceSummary[];
  bootstrapFailedDeviceIds: ReadonlySet<string>;
}

export interface RemoteSessionBootstrapFailuresInput {
  selectedMachineId: MachineSelection;
  devices: readonly SwitcherDevice[];
  bootstrapFailedDeviceIds: ReadonlySet<string>;
}

export interface RemoteSessionBootstrapLoadingDevicesInput {
  selectedMachineId: MachineSelection;
  devices: readonly SwitcherDevice[];
  bootstrapLoadingDeviceIds: ReadonlySet<string>;
}

function selectRemoteSessionBootstrapDevices(
  selectedMachineId: MachineSelection,
  devices: readonly SwitcherDevice[],
  deviceIds: ReadonlySet<string>,
): SwitcherDevice[] {
  if (deviceIds.size === 0) return [];
  const selectedRemoteIds =
    selectedMachineId === MACHINE_ALL
      ? null
      : new Set(selectedMachineId.filter((id) => id !== MACHINE_LOCAL));
  if (selectedRemoteIds?.size === 0) return [];
  return devices.filter(
    (device) =>
      deviceIds.has(device.deviceId) &&
      device.status !== 'rejected' &&
      (selectedRemoteIds === null || selectedRemoteIds.has(device.deviceId)),
  );
}

export function selectRemoteSessionBootstrapLoadingDevices({
  selectedMachineId,
  devices,
  bootstrapLoadingDeviceIds,
}: RemoteSessionBootstrapLoadingDevicesInput): SwitcherDevice[] {
  return selectRemoteSessionBootstrapDevices(selectedMachineId, devices, bootstrapLoadingDeviceIds);
}

export function selectRemoteSessionBootstrapFailures({
  selectedMachineId,
  devices,
  bootstrapFailedDeviceIds,
}: RemoteSessionBootstrapFailuresInput): SwitcherDevice[] {
  return selectRemoteSessionBootstrapDevices(selectedMachineId, devices, bootstrapFailedDeviceIds);
}

export interface TaskReadRow extends TaskRead {
  name: string;
  online: boolean | undefined;
}

export function selectTaskReadRows(input: {
  selectedMachineId: MachineSelection;
  devices: readonly SwitcherDevice[];
  directory: readonly { deviceId: string; online: boolean }[] | null;
  status: ListStatusFilter;
  notices: readonly TaskRead[];
  activeFailedDeviceIds: ReadonlySet<string>;
  archivedFailedDeviceIds: ReadonlySet<string>;
  archivedLoadedDeviceIds: ReadonlySet<string>;
}): { failures: TaskReadRow[]; recoveries: TaskReadRow[] } {
  const failures: TaskReadRow[] = [];
  const recoveries: TaskReadRow[] = [];
  for (const status of ['active', 'archived'] as const) {
    if (status === 'archived' && input.status === 'active') continue;
    const failed = status === 'active' ? input.activeFailedDeviceIds : input.archivedFailedDeviceIds;
    const notices = new Map(input.notices.filter((row) => row.status === status).map((row) => [row.deviceId, row]));
    const devices = selectRemoteSessionBootstrapDevices(
      input.selectedMachineId, input.devices, new Set([...failed, ...notices.keys()]),
    );
    for (const { deviceId, name } of devices) {
      if (status === 'active' && input.status === 'archived' && input.archivedLoadedDeviceIds.has(deviceId)) continue;
      const online = input.directory?.find((device) => device.deviceId === deviceId)?.online;
      const read = notices.get(deviceId);
      if (read?.failure || failed.has(deviceId)) {
        failures.push({
          deviceId, name, status, online, failure: read?.failure ?? 'unknown',
          lastSuccessAt: read?.lastSuccessAt ?? null, recoveredAt: null,
        });
      } else if (read?.recoveredAt != null) {
        recoveries.push({ ...read, name, online });
      }
    }
  }
  return {
    failures,
    recoveries: recoveries.filter((row) => !failures.some((failure) => failure.deviceId === row.deviceId)),
  };
}

export function shouldWaitForRemoteSessionBootstrap({
  selectedMachineId,
  deviceListSettled,
  devices,
  syncedDevices,
  bootstrapFailedDeviceIds,
}: RemoteSessionBootstrapLoadingInput): boolean {
  const selectedRemoteIds =
    selectedMachineId === MACHINE_ALL
      ? null
      : new Set(selectedMachineId.filter((id) => id !== MACHINE_LOCAL));
  if (selectedRemoteIds?.size === 0) return false;

  const syncedIds = new Set(syncedDevices.map((device) => device.deviceId));
  if (
    selectedRemoteIds !== null &&
    [...selectedRemoteIds].every((deviceId) => syncedIds.has(deviceId))
  ) {
    return false;
  }
  if (!deviceListSettled) return true;

  return devices.some(
    (device) =>
      device.status === 'connecting' &&
      !syncedIds.has(device.deviceId) &&
      !bootstrapFailedDeviceIds.has(device.deviceId) &&
      (selectedRemoteIds === null || selectedRemoteIds.has(device.deviceId)),
  );
}

export function getSelectedMachinePlaceholder({
  rawSelection,
  devices,
  syncedDevices,
  bootstrapFailedDeviceIds,
}: SelectedMachinePlaceholderInput): 'connecting' | 'offline' | null {
  const effective = normalizeSelectedMachineId(rawSelection, selectableDeviceIds(devices));
  if (effective === MACHINE_ALL || effective.includes(MACHINE_LOCAL)) return null;
  let allOffline = true;
  for (const deviceId of effective) {
    const selectedDevice = devices.find((device) => device.deviceId === deviceId);
    if (selectedDevice?.status !== 'connecting' || bootstrapFailedDeviceIds.has(deviceId)) {
      return null;
    }
    const cachedSessionCount =
      syncedDevices.find((device) => device.deviceId === deviceId)?.sessionCount ?? 0;
    if (cachedSessionCount > 0) return null;
    allOffline &&= !selectedDevice.online && isRemoteDeviceMarkedDisconnected(deviceId);
  }
  return allOffline ? 'offline' : 'connecting';
}

export function useSwitcherDevices(): SwitcherDevice[] {
  const fullList = useDeviceLinkDeviceList();
  const registeredDeviceIds = useRegisteredDeviceIds();
  const synced = useRemoteDevices();
  const revoked = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  return useMemo(
    () => buildSwitcherDevices({ fullList, registeredDeviceIds, syncedDevices: synced, revoked }),
    [fullList, registeredDeviceIds, synced, revoked],
  );
}

export function resolveSelectableIdsForNormalize(
  deviceList: readonly DeviceLinkDeviceView[] | null,
  deviceListSettled: boolean,
  devices: readonly SwitcherDevice[],
): readonly string[] | null {
  if (deviceList === null && !deviceListSettled) return null;
  return selectableDeviceIds(devices);
}

function useSelectableIdsForNormalize(
  devices: readonly SwitcherDevice[],
): readonly string[] | null {
  const deviceList = useDeviceLinkDeviceList();
  const deviceListSettled = useDeviceLinkDeviceListSettled();
  return useMemo(
    () => resolveSelectableIdsForNormalize(deviceList, deviceListSettled, devices),
    [deviceList, deviceListSettled, devices],
  );
}

export function shouldShowMachineSwitcher(
  rawSelection: MachineSelection,
  devices: readonly SwitcherDevice[],
): boolean {
  return (
    devices.length > 0 ||
    (rawSelection !== MACHINE_ALL && rawSelection.some((id) => id !== MACHINE_LOCAL))
  );
}

export function useEffectiveSelectedMachineId(): MachineSelection {
  const raw = useSelectedMachineId();
  const devices = useSwitcherDevices();
  const selectable = useSelectableIdsForNormalize(devices);
  return useMemo(() => normalizeSelectedMachineId(raw, selectable), [raw, selectable]);
}

export function getEffectiveSelectedMachineId(): MachineSelection {
  const deviceList = readDeviceLinkDeviceList();
  const devices = buildSwitcherDevices({
    fullList: deviceList,
    registeredDeviceIds: readRegisteredDeviceIds(),
    syncedDevices: remoteProjectsStore.getDeviceList(),
    revoked: revokedDevicesStore.getSnapshot(),
  });
  return normalizeSelectedMachineId(
    getSelectedMachineId(),
    resolveSelectableIdsForNormalize(deviceList, readDeviceLinkDeviceListSettled(), devices),
  );
}

export function useSelectedMachinePlaceholder(): ReturnType<typeof getSelectedMachinePlaceholder> {
  const rawSelection = useSelectedMachineId();
  const devices = useSwitcherDevices();
  return useSyncExternalStore(remoteProjectsStore.subscribe, () =>
    getSelectedMachinePlaceholder({
      rawSelection,
      devices,
      syncedDevices: remoteProjectsStore.getDeviceList(),
      bootstrapFailedDeviceIds: remoteProjectsStore.getBootstrapFailedDeviceIds(),
    }),
  );
}

export function useRemoteSessionBootstrapLoading(selectedMachineId: MachineSelection): boolean {
  const deviceListSettled = useDeviceLinkDeviceListSettled();
  const devices = useSwitcherDevices();
  const synced = useRemoteDevices();
  const bootstrapLoadingDeviceIds = useRemoteBootstrapLoadingDeviceIds();
  const bootstrapFailedDeviceIds = useRemoteBootstrapFailedDeviceIds();
  return useMemo(() => {
    const explicitlyLoading = selectRemoteSessionBootstrapLoadingDevices({
      selectedMachineId,
      devices,
      bootstrapLoadingDeviceIds,
    });
    return (
      explicitlyLoading.length > 0 ||
      shouldWaitForRemoteSessionBootstrap({
        selectedMachineId,
        deviceListSettled,
        devices,
        syncedDevices: synced,
        bootstrapFailedDeviceIds,
      })
    );
  }, [
    selectedMachineId,
    deviceListSettled,
    devices,
    synced,
    bootstrapLoadingDeviceIds,
    bootstrapFailedDeviceIds,
  ]);
}

export function useRemoteSessionBootstrapLoadingDevices(
  selectedMachineId: MachineSelection,
): SwitcherDevice[] {
  const devices = useSwitcherDevices();
  const bootstrapLoadingDeviceIds = useRemoteBootstrapLoadingDeviceIds();
  return useMemo(
    () =>
      selectRemoteSessionBootstrapLoadingDevices({
        selectedMachineId,
        devices,
        bootstrapLoadingDeviceIds,
      }),
    [selectedMachineId, devices, bootstrapLoadingDeviceIds],
  );
}

export function useRemoteSessionBootstrapFailures(
  selectedMachineId: MachineSelection,
): SwitcherDevice[] {
  const devices = useSwitcherDevices();
  const bootstrapFailedDeviceIds = useRemoteBootstrapFailedDeviceIds();
  return useMemo(
    () =>
      selectRemoteSessionBootstrapFailures({
        selectedMachineId,
        devices,
        bootstrapFailedDeviceIds,
      }),
    [selectedMachineId, devices, bootstrapFailedDeviceIds],
  );
}

export interface MachineSwitcherState {
  devices: SwitcherDevice[];
  selectedDeviceId: MachineSelection;
  hasRemote: boolean;
  select: (next: MachineSelection) => void;
  toggle: (id: string) => void;
}

export function useMachineSwitcher(): MachineSwitcherState {
  const devices = useSwitcherDevices();
  const raw = useSelectedMachineId();
  const normalizeSelectable = useSelectableIdsForNormalize(devices);
  const effective = useMemo(
    () => normalizeSelectedMachineId(raw, normalizeSelectable),
    [raw, normalizeSelectable],
  );

  const toggleSelectable = useMemo(() => selectableDeviceIds(devices), [devices]);
  const toggle = useCallback(
    (id: string) => {
      setSelectedMachineId(toggleMachineSelection(raw, id, toggleSelectable));
    },
    [raw, toggleSelectable],
  );

  return {
    devices,
    selectedDeviceId: effective,
    hasRemote: shouldShowMachineSwitcher(raw, devices),
    select: setSelectedMachineId,
    toggle,
  };
}
