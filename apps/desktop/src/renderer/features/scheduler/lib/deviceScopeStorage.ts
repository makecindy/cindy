import {
  ALL_SCHEDULE_DEVICES,
  LOCAL_SCHEDULE_DEVICE,
  type SchedulerDeviceScope,
} from './schedulerTransport';

const STORAGE_KEY = 'xdt:scheduler.deviceScope';

export function loadDeviceScope(): SchedulerDeviceScope {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)?.trim();
    if (!raw) return LOCAL_SCHEDULE_DEVICE;
    return raw;
  } catch {
    return LOCAL_SCHEDULE_DEVICE;
  }
}

export function persistDeviceScope(scope: SchedulerDeviceScope): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, scope);
  } catch {
  }
}

export function resolveEffectiveDeviceScope(
  scope: SchedulerDeviceScope,
  availableDeviceIds: ReadonlySet<string>,
  devicesLoaded: boolean,
): SchedulerDeviceScope {
  if (scope === LOCAL_SCHEDULE_DEVICE) return LOCAL_SCHEDULE_DEVICE;
  if (!devicesLoaded) return scope;
  if (availableDeviceIds.size === 0) return LOCAL_SCHEDULE_DEVICE;
  if (scope === ALL_SCHEDULE_DEVICES) return ALL_SCHEDULE_DEVICES;
  return availableDeviceIds.has(scope) ? scope : LOCAL_SCHEDULE_DEVICE;
}
