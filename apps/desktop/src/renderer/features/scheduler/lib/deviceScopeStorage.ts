/**
 * deviceScopeStorage — 自动化页面独立的设备范围持久化。
 * ---------------------------------------------------------------------------
 * 行为约定：
 * - 首次打开默认 'local'（仅本机），不跟随侧栏 MachineSwitcherMenu，保持页面独立状态。
 * - 用户在自动化页顶栏主动切换设备后落盘，下次进入恢复上次选择。
 * - URL 深链（?device=<id>）属于程序性聚焦，不覆写用户偏好。
 * - 持久化的远程设备被移除或当前没有任何远程设备时，展示层优雅回落到 'local'，
 *   但启动瞬间设备目录未结算时不误清偏好。
 */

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
    /* ignore quota / disabled storage */
  }
}

/**
 * 读时归一化：将保存的范围解析为当前真正可展示的范围。
 * - 设备目录尚未结算（devicesLoaded === false）时保留原值，避免冷启动瞬间回落。
 * - 无任何可控远程设备时收敛回 'local'。
 * - 保存了某台已解绑的远程设备 ID 时回落到 'local'（在线/离线仍在目录内的保留）。
 */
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
