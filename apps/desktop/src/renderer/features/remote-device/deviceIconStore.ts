/**
 * deviceIconStore —— 账号级自定义设备图标持久化 + 官方云主机 ID 缓存。
 * ---------------------------------------------------------------------------
 * - 图标偏好按当前 dataOwnerId 隔离落盘到 localStorage（离线/本地模式走 'local'），
 *   跨窗口经 storage 事件实时同步，并监听 dataOwnerGeneration 切换账号自动换仓。
 * - 默认值（null / 未设置）：官方云主机显示 Cindy 图标，其余设备显示 OS 平台图标。
 * - 同时缓存账号已知的官方云主机 deviceId（由云主机列表 / CIS 目录写入），让侧栏
 *   设备下拉菜单在未打开设备管理器前也能即时识别官方云主机并展示 Cindy 图标。
 */

import { useSyncExternalStore } from 'react';
import { isCloudDeviceId } from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const ICON_STORAGE_PREFIX = 'cindy.remoteDevices.icons.v1:';
const CLOUD_IDS_STORAGE_PREFIX = 'cindy.remoteDevices.cloudIds.v1:';
const MAX_STORED_DEVICES = 200;

export const DEVICE_PRESET_ICON_IDS = [
  'cindy',
  'macbook',
  'mac-studio',
  'mac-mini',
  'imac',
  'mac-pro',
  'laptop',
  'desktop',
  'pc-case',
  'mini-pc',
  'server',
  'nas',
  'cloud',
  'handheld',
  'smartphone',
  'tablet',
  'terminal',
  'apple',
  'windows',
  'linux',
  'android',
  'ubuntu',
  'debian',
  'arch',
  'fedora',
  'nixos',
  'alpine',
  'raspberry-pi',
  'docker',
  'home',
  'building',
  'briefcase',
  'globe',
  'sparkles',
  'rocket',
  'wrench',
  'shield',
  'bot',
  'gamepad',
] as const;

export type DevicePresetIcon = (typeof DEVICE_PRESET_ICON_IDS)[number];
export type DeviceCustomImage = `data:image/png;base64,${string}`;
export type DeviceCustomIcon = DevicePresetIcon | DeviceCustomImage;

const PRESET_SET: ReadonlySet<string> = new Set(DEVICE_PRESET_ICON_IDS);

export function isDevicePresetIcon(value: unknown): value is DevicePresetIcon {
  return typeof value === 'string' && PRESET_SET.has(value);
}

/** 仅接受由前端 canvas 规整过的 48×48 PNG 缩略图（与 ProviderAppearanceDialog 同口径）。 */
export function isDeviceCustomImage(value: unknown): value is DeviceCustomImage {
  return (
    typeof value === 'string' &&
    value.length <= 16_384 &&
    (value.length - 22) % 4 === 0 &&
    /^data:image\/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAw[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

export function isValidDeviceCustomIcon(value: unknown): value is DeviceCustomIcon {
  return isDevicePresetIcon(value) || isDeviceCustomImage(value);
}

export function currentDeviceIconAccountKey(): string {
  return getDataOwnerGeneration().dataOwnerId?.trim() || 'local';
}

type IconMap = Readonly<Record<string, DeviceCustomIcon>>;
const EMPTY_ICON_MAP: IconMap = Object.freeze({});
const EMPTY_CLOUD_IDS: readonly string[] = Object.freeze([]);

const iconCache = new Map<string, IconMap>();
const cloudIdCache = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();
let listenersInstalled = false;
let version = 0;

function notify() {
  version += 1;
  for (const fn of listeners) fn();
}

function readIconMap(accountKey: string): IconMap {
  if (typeof window === 'undefined') return EMPTY_ICON_MAP;
  try {
    const raw = window.localStorage.getItem(`${ICON_STORAGE_PREFIX}${accountKey}`);
    if (!raw) return EMPTY_ICON_MAP;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_ICON_MAP;
    const clean: Record<string, DeviceCustomIcon> = {};
    for (const [id, icon] of Object.entries(parsed as Record<string, unknown>)) {
      if (id && isValidDeviceCustomIcon(icon)) clean[id] = icon;
    }
    return Object.keys(clean).length > 0 ? Object.freeze(clean) : EMPTY_ICON_MAP;
  } catch {
    return EMPTY_ICON_MAP;
  }
}

function writeIconMap(accountKey: string, map: IconMap): void {
  if (typeof window === 'undefined') return;
  try {
    const entries = Object.entries(map).slice(-MAX_STORED_DEVICES);
    if (entries.length === 0) {
      window.localStorage.removeItem(`${ICON_STORAGE_PREFIX}${accountKey}`);
    } else {
      window.localStorage.setItem(
        `${ICON_STORAGE_PREFIX}${accountKey}`,
        JSON.stringify(Object.fromEntries(entries)),
      );
    }
  } catch {
    // Storage unavailable or full: retain in-memory map for current session.
  }
}

function readCloudIds(accountKey: string): readonly string[] {
  if (typeof window === 'undefined') return EMPTY_CLOUD_IDS;
  try {
    const raw = window.localStorage.getItem(`${CLOUD_IDS_STORAGE_PREFIX}${accountKey}`);
    if (!raw) return EMPTY_CLOUD_IDS;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return EMPTY_CLOUD_IDS;
    const clean = [
      ...new Set(parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)),
    ].slice(-MAX_STORED_DEVICES);
    return clean.length > 0 ? Object.freeze(clean) : EMPTY_CLOUD_IDS;
  } catch {
    return EMPTY_CLOUD_IDS;
  }
}

function writeCloudIds(accountKey: string, ids: readonly string[]): void {
  if (typeof window === 'undefined') return;
  try {
    if (ids.length === 0) {
      window.localStorage.removeItem(`${CLOUD_IDS_STORAGE_PREFIX}${accountKey}`);
    } else {
      window.localStorage.setItem(
        `${CLOUD_IDS_STORAGE_PREFIX}${accountKey}`,
        JSON.stringify(ids.slice(-MAX_STORED_DEVICES)),
      );
    }
  } catch {
    // Storage unavailable or full: retain in-memory list for current session.
  }
}

function ensureExternalListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;
  subscribeDataOwnerGeneration(() => notify());
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (event.key === null) {
        iconCache.clear();
        cloudIdCache.clear();
        notify();
        return;
      }
      if (event.key.startsWith(ICON_STORAGE_PREFIX)) {
        const accountKey = event.key.slice(ICON_STORAGE_PREFIX.length);
        iconCache.set(accountKey, readIconMap(accountKey));
        notify();
      } else if (event.key.startsWith(CLOUD_IDS_STORAGE_PREFIX)) {
        const accountKey = event.key.slice(CLOUD_IDS_STORAGE_PREFIX.length);
        cloudIdCache.set(accountKey, readCloudIds(accountKey));
        notify();
      }
    });
  }
}

function getIconMapForAccount(accountKey: string): IconMap {
  ensureExternalListeners();
  const cached = iconCache.get(accountKey);
  if (cached) return cached;
  const loaded = readIconMap(accountKey);
  iconCache.set(accountKey, loaded);
  return loaded;
}

function getCloudIdsForAccount(accountKey: string): readonly string[] {
  ensureExternalListeners();
  const cached = cloudIdCache.get(accountKey);
  if (cached) return cached;
  const loaded = readCloudIds(accountKey);
  cloudIdCache.set(accountKey, loaded);
  return loaded;
}

function subscribe(listener: () => void): () => void {
  ensureExternalListeners();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getDeviceCustomIcon(
  deviceId: string | null | undefined,
  accountKey = currentDeviceIconAccountKey(),
): DeviceCustomIcon | null {
  if (!deviceId) return null;
  return getIconMapForAccount(accountKey)[deviceId] ?? null;
}

export function setDeviceCustomIcon(
  deviceId: string,
  icon: DeviceCustomIcon | null,
  accountKey = currentDeviceIconAccountKey(),
): void {
  if (!deviceId) return;
  const current = getIconMapForAccount(accountKey);
  const existing = current[deviceId] ?? null;
  if (icon !== null && !isValidDeviceCustomIcon(icon)) return;
  if (existing === icon) return;
  const next: Record<string, DeviceCustomIcon> = { ...current };
  if (icon === null) {
    delete next[deviceId];
  } else {
    next[deviceId] = icon;
  }
  const boundedEntries = Object.entries(next).slice(-MAX_STORED_DEVICES);
  const frozen: IconMap =
    boundedEntries.length > 0 ? Object.freeze(Object.fromEntries(boundedEntries)) : EMPTY_ICON_MAP;
  iconCache.set(accountKey, frozen);
  writeIconMap(accountKey, frozen);
  notify();
}

export function forgetDeviceCustomIcon(
  deviceId: string,
  accountKey = currentDeviceIconAccountKey(),
): void {
  setDeviceCustomIcon(deviceId, null, accountKey);
}

export function recordKnownCloudDeviceIds(
  deviceIds: readonly string[],
  accountKey = currentDeviceIconAccountKey(),
): void {
  const clean = [
    ...new Set(deviceIds.filter((id) => typeof id === 'string' && id.length > 0)),
  ].slice(-MAX_STORED_DEVICES);
  const current = getCloudIdsForAccount(accountKey);
  if (current.length === clean.length && current.every((id, index) => id === clean[index])) return;
  const frozen = clean.length > 0 ? Object.freeze(clean) : EMPTY_CLOUD_IDS;
  cloudIdCache.set(accountKey, frozen);
  writeCloudIds(accountKey, frozen);
  notify();
}

export function isKnownOfficialCloudDevice(
  deviceId: string | null | undefined,
  accountKey = currentDeviceIconAccountKey(),
): boolean {
  if (!deviceId) return false;
  if (isCloudDeviceId(deviceId)) return true;
  return getCloudIdsForAccount(accountKey).includes(deviceId);
}

/** 订阅单台设备的自定义图标（未定制返回 null）。 */
export function useDeviceCustomIcon(deviceId: string | null | undefined): DeviceCustomIcon | null {
  return useSyncExternalStore(
    subscribe,
    () => {
      void version;
      return getDeviceCustomIcon(deviceId);
    },
    () => null,
  );
}

/** 订阅某台设备是否属于已知官方云主机（CIS 或云主机）。 */
export function useIsOfficialCloudDevice(deviceId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      void version;
      return isKnownOfficialCloudDevice(deviceId);
    },
    () => isCloudDeviceId(deviceId),
  );
}

export function __resetDeviceIconStoreForTests(): void {
  iconCache.clear();
  cloudIdCache.clear();
  listeners.clear();
  version += 1;
}
