import { useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isCloudDeviceId, type DeviceView } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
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
const hydratingAccounts = new Map<string, Promise<IconMap>>();
const hydratedAccounts = new Set<string>();
const pendingIconWrites = new Map<string, Promise<void>>();
const metadataByDevice = new Map<string, MobileDeviceIconMetadata>();
let metadataAccountKey: string | null = null;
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

function accountMetadata(): Map<string, MobileDeviceIconMetadata> {
  const accountKey = currentMobileDeviceIconAccountKey();
  if (accountKey !== metadataAccountKey) {
    metadataByDevice.clear();
    metadataAccountKey = accountKey;
  }
  return metadataByDevice;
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
  const existing = hydratingAccounts.get(accountKey);
  if (existing) return existing;
  const pending = AsyncStorage.getItem(`${ICON_STORAGE_PREFIX}${accountKey}`)
    .then((raw) => {
      const loaded = parseIconMap(raw);
      hydratedAccounts.add(accountKey);
      iconCache.set(accountKey, loaded);
      notify();
      return loaded;
    })
    .catch(() => iconCache.get(accountKey) ?? EMPTY_ICON_MAP)
    .finally(() => hydratingAccounts.delete(accountKey));
  hydratingAccounts.set(accountKey, pending);
  return pending;
}

function persistIconMap(accountKey: string, map: IconMap): Promise<void> {
  const previous = pendingIconWrites.get(accountKey);
  const write = previous
    ? previous.then(() => writeIconMap(accountKey, map))
    : writeIconMap(accountKey, map);
  pendingIconWrites.set(accountKey, write);
  void write.then(() => {
    if (pendingIconWrites.get(accountKey) === write) pendingIconWrites.delete(accountKey);
  });
  return write;
}

async function writeIconMap(accountKey: string, map: IconMap): Promise<void> {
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
): Promise<boolean> {
  if (!deviceId || (icon !== null && !isValidDeviceCustomIcon(icon))) return false;
  if (!hydratedAccounts.has(accountKey)) {
    await hydrateMobileDeviceIcons(accountKey);
  }
  if (!hydratedAccounts.has(accountKey)) return false;
  const current = iconCache.get(accountKey) ?? EMPTY_ICON_MAP;
  const existing = current[deviceId] ?? null;
  if (existing === icon) return true;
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
  notify();
  await persistIconMap(accountKey, frozen);
  return true;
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
  const metadata = accountMetadata();
  let changed = false;
  for (const device of devices) {
    if (!device.deviceId) continue;
    const prev = metadata.get(device.deviceId);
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
      metadata.set(device.deviceId, next);
      changed = true;
    }
  }
  if (changed) notify();
}

export function getMobileDeviceIconMetadata(
  deviceId: string | null | undefined,
): MobileDeviceIconMetadata | null {
  if (!deviceId) return null;
  return accountMetadata().get(deviceId) ?? null;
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
  if (isMobilePlatform(normalized)) return 'iphone';
  return 'desktopcomputer';
}

export function __resetMobileDeviceIconStoreForTests(): void {
  iconCache.clear();
  hydratingAccounts.clear();
  hydratedAccounts.clear();
  pendingIconWrites.clear();
  metadataByDevice.clear();
  metadataAccountKey = null;
  listeners.clear();
  storeVersion += 1;
}
