import { useEffect, useMemo, useRef, useState } from 'react';
import { isCindyApp, isControllableDevice as isControllableCindyDevice, isMobilePlatform } from '@cindy/maker-shared/device-list';
import {
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListAuthoritative,
  useDeviceLinkDeviceListRequestState,
  type DeviceLinkDeviceListStatus,
} from '@/features/device-link/useDeviceLinkDeviceList';

export interface ControllableDevice {
  deviceId: string;
  name: string;
  platform: string | null;
}

export function isControllableDevice(d: DeviceLinkDeviceView): boolean {
  return d.controlEnabled && isControllableCindyDevice(d);
}

export function toControllableDevices(list: readonly DeviceLinkDeviceView[]): ControllableDevice[] {
  return list
    .filter(isControllableDevice)
    .map((d) => ({ deviceId: d.deviceId, name: d.name, platform: d.platform }));
}

export function sameControllableList(
  a: readonly ControllableDevice[],
  b: readonly ControllableDevice[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].deviceId !== b[i].deviceId || a[i].name !== b[i].name || a[i].platform !== b[i].platform) {
      return false;
    }
  }
  return true;
}

export interface SelectableDevice extends ControllableDevice {
  online: boolean;
}

export function isSelectableDevice(d: DeviceLinkDeviceView): boolean {
  if (d.isSelf || !d.controlEnabled || !isCindyApp(d.app) || isMobilePlatform(d.platform)) return false;
  return d.online ? d.remoteControlEnabled : true;
}

export function toSelectableDevices(list: readonly DeviceLinkDeviceView[]): SelectableDevice[] {
  return list
    .filter(isSelectableDevice)
    .map((d) => ({ deviceId: d.deviceId, name: d.name, platform: d.platform, online: d.online }));
}

export function sameSelectableList(
  a: readonly SelectableDevice[],
  b: readonly SelectableDevice[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].deviceId !== b[i].deviceId ||
      a[i].name !== b[i].name ||
      a[i].platform !== b[i].platform ||
      a[i].online !== b[i].online
    ) {
      return false;
    }
  }
  return true;
}

export function useSelectableDevices(): SelectableDevicesSnapshot {
  const list = useDeviceLinkDeviceList();
  const { status } = useDeviceLinkDeviceListRequestState();
  const authoritative = useDeviceLinkDeviceListAuthoritative();
  const previous = useRef(EMPTY_SELECTABLE_DEVICES);
  const next = useMemo(
    () => nextSelectableDevices(previous.current, list, status, authoritative),
    [list, status, authoritative],
  );
  previous.current = next;
  return next;
}

export interface SelectableDevicesSnapshot {
  devices: SelectableDevice[];
  loaded: boolean;
}

const EMPTY_SELECTABLE_DEVICES: SelectableDevicesSnapshot = { devices: [], loaded: false };

export function nextSelectableDevices(
  previous: SelectableDevicesSnapshot,
  list: readonly DeviceLinkDeviceView[] | null,
  status: DeviceLinkDeviceListStatus,
  authoritative = true,
): SelectableDevicesSnapshot {
  let devices = list ? toSelectableDevices(list)
    : status === 'ready' ? []
    : previous.devices.map((d) => (d.online ? { ...d, online: false } : d));
  if (sameSelectableList(previous.devices, devices)) devices = previous.devices;
  const loaded =
    (status === 'ready' && (list === null || authoritative)) ||
    (status === 'loading' && list !== null && previous.loaded);
  return devices === previous.devices && loaded === previous.loaded ? previous : { devices, loaded };
}

export function useControllableDevices(): ControllableDevice[] {
  const [devices, setDevices] = useState<ControllableDevice[]>([]);

  useEffect(() => {
    const deviceLink = (window as Partial<Window>).electronAPI?.deviceLink;
    if (!deviceLink) return;
    let cancelled = false;
    const refresh = async () => {
      try {
        const { devices: list } = await deviceLink.listDevices();
        if (cancelled) return;
        const next = toControllableDevices(list);
        setDevices((prev) => (sameControllableList(prev, next) ? prev : next));
      } catch {
        if (!cancelled) setDevices((prev) => (prev.length === 0 ? prev : []));
      }
    };
    void refresh();
    const off = deviceLink.onPresenceChanged(() => {
      void refresh();
    });
    const offControlTarget = deviceLink.onControlTargetChanged(() => {
      void refresh();
    });
    return () => {
      cancelled = true;
      off();
      offControlTarget();
    };
  }, []);

  return devices;
}
