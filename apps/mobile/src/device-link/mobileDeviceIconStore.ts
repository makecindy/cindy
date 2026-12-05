/**
 * mobileDeviceIconStore —— 移动端账号级自定义设备图标持久化 + 在线设备图标元数据缓存。
 * ---------------------------------------------------------------------------
 * 一期（本地化）：
 * - 按当前账号（getMobileAuthOwner().accountKey || 'local'）在 AsyncStorage 隔离落盘；
 * - 切账号时订阅 subscribeMobileAuthOwner 自动换仓，不串号；
 * - 同时维护一份轻量的设备硬件元数据映射（platform / modelLabel / osVersion / name / app），
 *   由 HomeSurface 与 useDeviceManagement 在拉取设备列表或收到 presence 补丁时写入，
 *   让侧栏/项目行/操作菜单/详情页等任意位置的 LinkedMobileDeviceIcon 共享同一份自动硬件识别结果。
 */

import { useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isCloudDeviceId, type DeviceView } from '@cindy/device-link';
import {
  isValidDeviceCustomIcon,
  resolveAutoDevicePreset,
  type DeviceCustomIcon,
  type DevicePresetIcon,
} from '@cindy/maker-shared/device-icons';
import {
  getMobileAuthOwner,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';

const ICON_STORAGE_PREFIX = 'cindy.mobile.deviceIcons.v1:';
const MAX_STORED_DEVICES = 200;

export interface MobileDeviceIconMetadata {
  deviceId: string;
  platform: string | null;
  modelLabel: string | null;
  osVersion: string | null;
  name: string | null;
  app: string | null;
}

type IconMap = Readonly<Record<string, DeviceCustomIcon>>;
const EMPTY_ICON_MAP: IconMap = Object.freeze({});

const iconCache = new Map<string, IconMap>();
const hydratingAccounts = new Set<string>();
const hydratedAccounts = new Set<string>();
const metadataByDevice = new Map<string, MobileDeviceIconMetadata>();
const listeners = new Set<() => void>();
let ownerListenerInstalled = false;
let storeVersion = 0;

function notify(): void {
  storeVersion += 1;
  for (const listener of listeners) listener();
}

export function currentMobileDeviceIconAccountKey(): string {
  const owner = getMobileAuthOwner();
  return owner.accountKey.trim() || owner.accountId.trim() || 'local';
}

function ensureOwnerListener(): void {
  if (ownerListenerInstalled) return;
  ownerListenerInstalled = true;
  subscribeMobileAuthOwner(() => {
    void hydrateMobileDeviceIcons(currentMobileDeviceIconAccountKey());
    notify();
  });
}

function parseIconMap(raw: string | null): IconMap {
  if (!raw) return EMPTY_ICON_MAP;
  try {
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

export async function hydrateMobileDeviceIcons(
  accountKey = currentMobileDeviceIconAccountKey(),
): Promise<IconMap> {
  ensureOwnerListener();
  if (hydratedAccounts.has(accountKey)) {
    return iconCache.get(accountKey) ?? EMPTY_ICON_MAP;
  }
  if (hydratingAccounts.has(accountKey)) {
    return iconCache.get(accountKey) ?? EMPTY_ICON_MAP;
  }
  hydratingAccounts.add(accountKey);
  try {
    const raw = await AsyncStorage.getItem(`${ICON_STORAGE_PREFIX}${accountKey}`);
    const loaded = parseIconMap(raw);
    hydratedAccounts.add(accountKey);
    // Preserve any local writes that occurred while AsyncStorage was hydrating.
    const pending = iconCache.get(accountKey);
    const merged: IconMap = pending && Object.keys(pending).length > 0
      ? Object.freeze({ ...loaded, ...pending })
      : loaded;
    iconCache.set(accountKey, merged);
    notify();
    return merged;
  } catch {
    return iconCache.get(accountKey) ?? EMPTY_ICON_MAP;
  } finally {
    hydratingAccounts.delete(accountKey);
  }
}

async function persistIconMap(accountKey: string, map: IconMap): Promise<void> {
  try {
    const entries = Object.entries(map).slice(-MAX_STORED_DEVICES);
    if (entries.length === 0) {
      await AsyncStorage.removeItem(`${ICON_STORAGE_PREFIX}${accountKey}`);
    } else {
      await AsyncStorage.setItem(
        `${ICON_STORAGE_PREFIX}${accountKey}`,
        JSON.stringify(Object.fromEntries(entries)),
      );
    }
  } catch {
    // Storage unavailable or full: retain in-memory map for current session.
  }
}

function getIconMapForAccount(accountKey: string): IconMap {
  ensureOwnerListener();
  if (!hydratedAccounts.has(accountKey) && !hydratingAccounts.has(accountKey)) {
    void hydrateMobileDeviceIcons(accountKey);
  }
  return iconCache.get(accountKey) ?? EMPTY_ICON_MAP;
}

function subscribe(listener: () => void): () => void {
  ensureOwnerListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMobileDeviceCustomIcon(
  deviceId: string | null | undefined,
  accountKey = currentMobileDeviceIconAccountKey(),
): DeviceCustomIcon | null {
  if (!deviceId) return null;
  return getIconMapForAccount(accountKey)[deviceId] ?? null;
}

export async function setMobileDeviceCustomIcon(
  deviceId: string,
  icon: DeviceCustomIcon | null,
  accountKey = currentMobileDeviceIconAccountKey(),
): Promise<void> {
  if (!deviceId) return;
  if (icon !== null && !isValidDeviceCustomIcon(icon)) return;
  if (!hydratedAccounts.has(accountKey)) {
    await hydrateMobileDeviceIcons(accountKey);
  }
  const current = iconCache.get(accountKey) ?? EMPTY_ICON_MAP;
  const existing = current[deviceId] ?? null;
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
  hydratedAccounts.add(accountKey);
  notify();
  await persistIconMap(accountKey, frozen);
}

export async function forgetMobileDeviceCustomIcon(
  deviceId: string,
  accountKey = currentMobileDeviceIconAccountKey(),
): Promise<void> {
  await setMobileDeviceCustomIcon(deviceId, null, accountKey);
}

export function recordMobileDeviceIconMetadata(
  devices: readonly Pick<DeviceView, 'deviceId' | 'name' | 'platform' | 'app' | 'deviceInfo'>[],
): void {
  let changed = false;
  for (const device of devices) {
    if (!device.deviceId) continue;
    const prev = metadataByDevice.get(device.deviceId);
    const next: MobileDeviceIconMetadata = {
      deviceId: device.deviceId,
      platform: device.platform ?? prev?.platform ?? null,
      modelLabel: device.deviceInfo?.modelLabel?.trim() || prev?.modelLabel || null,
      osVersion: device.deviceInfo?.osVersion?.trim() || prev?.osVersion || null,
      name: device.name?.trim() || prev?.name || null,
      app: device.app ?? prev?.app ?? null,
    };
    if (
      !prev
      || prev.platform !== next.platform
      || prev.modelLabel !== next.modelLabel
      || prev.osVersion !== next.osVersion
      || prev.name !== next.name
      || prev.app !== next.app
    ) {
      metadataByDevice.set(device.deviceId, next);
      changed = true;
    }
  }
  if (changed) notify();
}

export function getMobileDeviceIconMetadata(
  deviceId: string | null | undefined,
): MobileDeviceIconMetadata | null {
  if (!deviceId) return null;
  return metadataByDevice.get(deviceId) ?? null;
}

export function isOfficialCloudDevice(deviceId: string | null | undefined): boolean {
  return isCloudDeviceId(deviceId);
}

export function useMobileDeviceCustomIcon(
  deviceId: string | null | undefined,
): DeviceCustomIcon | null {
  return useSyncExternalStore(
    subscribe,
    () => {
      void storeVersion;
      return getMobileDeviceCustomIcon(deviceId);
    },
    () => null,
  );
}

export function useMobileDeviceIconMetadata(
  deviceId: string | null | undefined,
): MobileDeviceIconMetadata | null {
  return useSyncExternalStore(
    subscribe,
    () => {
      void storeVersion;
      return getMobileDeviceIconMetadata(deviceId);
    },
    () => null,
  );
}

export function useMobileDeviceIconsVersion(): number {
  return useSyncExternalStore(
    subscribe,
    () => storeVersion,
    () => 0,
  );
}

/** 供 iOS UIMenu 范围切换菜单使用的 SF Symbol 映射（保证 iOS 16+ 均有对应符号）。 */
export function resolveMobileDeviceSfSymbol(input: {
  deviceId?: string | null;
  platform?: string | null;
  modelLabel?: string | null;
  osVersion?: string | null;
  name?: string | null;
  app?: string | null;
  isCloudHost?: boolean;
}): string {
  const custom = getMobileDeviceCustomIcon(input.deviceId);
  const meta = getMobileDeviceIconMetadata(input.deviceId);
  const platform = input.platform ?? meta?.platform ?? null;
  const isCloudHost = input.isCloudHost ?? isOfficialCloudDevice(input.deviceId);
  const preset: DevicePresetIcon | null =
    custom && !custom.startsWith('data:')
      ? (custom as DevicePresetIcon)
      : resolveAutoDevicePreset({
          platform,
          isCloudHost,
          modelLabel: input.modelLabel ?? meta?.modelLabel,
          osVersion: input.osVersion ?? meta?.osVersion,
          name: input.name ?? meta?.name,
          app: input.app ?? meta?.app,
        });

  switch (preset) {
    case 'cindy':
    case 'cloud':
      return 'cloud';
    case 'macbook':
    case 'laptop':
      return 'laptopcomputer';
    case 'mac-studio':
      return 'macstudio';
    case 'mac-mini':
    case 'mini-pc':
      return 'macmini';
    case 'imac':
    case 'desktop':
    case 'windows':
      return 'desktopcomputer';
    case 'mac-pro':
    case 'pc-case':
      return 'macpro.gen3';
    case 'server':
    case 'nas':
      return 'server.rack';
    case 'handheld':
    case 'gamepad':
      return 'gamecontroller';
    case 'smartphone':
    case 'android':
      return 'iphone';
    case 'tablet':
      return 'ipad';
    case 'terminal':
    case 'ubuntu':
    case 'debian':
    case 'arch':
    case 'fedora':
    case 'nixos':
    case 'alpine':
    case 'linux':
      return 'terminal';
    case 'apple':
      return 'apple.logo';
    case 'docker':
      return 'shippingbox';
    case 'raspberry-pi':
    case 'bot':
      return 'cpu';
    case 'home':
      return 'house';
    case 'building':
      return 'building.2';
    case 'briefcase':
      return 'briefcase';
    case 'globe':
      return 'globe';
    case 'sparkles':
      return 'sparkles';
    case 'rocket':
      return 'paperplane';
    case 'wrench':
      return 'wrench';
    case 'shield':
      return 'shield';
    default:
      break;
  }

  const normalized = platform?.toLowerCase() ?? '';
  if (normalized === 'darwin') return 'desktopcomputer';
  if (normalized === 'linux') return 'server.rack';
  if (normalized === 'ios' || normalized === 'android') return 'iphone';
  return 'desktopcomputer';
}

export function __resetMobileDeviceIconStoreForTests(): void {
  iconCache.clear();
  hydratingAccounts.clear();
  hydratedAccounts.clear();
  metadataByDevice.clear();
  listeners.clear();
  storeVersion += 1;
}
