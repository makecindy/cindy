import { isCloudDeviceId } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import { devicePresetGlyphDocument, platformGlyphDocument, platformGlyphKind } from '../../shared/deviceIconGlyphs.js';
import {
  isDeviceCustomImage,
  type DeviceCustomIcon,
  type DeviceCustomImage,
  type DevicePresetIcon,
} from '../../shared/deviceIconPresets.js';
import { resolveAutoDevicePreset } from '../../shared/deviceIconResolver.js';
import { parseMenubarDeviceIconPrefs } from '../../shared/menubarDeviceIcons.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MENUBAR_CINDY_LOGO } from './logos.js';

export interface MenubarDeviceIconPrefsState {
  readonly dataOwnerId: string;
  readonly ownerGeneration: number;
  readonly icons: ReadonlyMap<string, DeviceCustomIcon>;
  readonly cloudIds: ReadonlySet<string>;
}

export interface MenubarDeviceIconOwner {
  dataOwnerId: string | null;
  generation: number;
}

let prefs: MenubarDeviceIconPrefsState | null = null;

export function acceptMenubarDeviceIconPrefs(
  payload: unknown,
  owner: MenubarDeviceIconOwner,
  normalizeImage: (image: DeviceCustomImage) => DeviceCustomImage | null = (image) => image,
): boolean {
  const parsed = parseMenubarDeviceIconPrefs(payload);
  if (!parsed) throwIpcError('INVALID_PARAMS', 'Device icon preferences are malformed');
  if (owner.dataOwnerId === null || parsed.dataOwnerId !== owner.dataOwnerId || parsed.ownerGeneration !== owner.generation) {
    return false;
  }
  const icons = new Map<string, DeviceCustomIcon>();
  for (const [deviceId, icon] of Object.entries(parsed.icons)) {
    const kept = isDeviceCustomImage(icon) ? normalizeImage(icon) : icon;
    if (kept) icons.set(deviceId, kept);
  }
  const next: MenubarDeviceIconPrefsState = {
    dataOwnerId: owner.dataOwnerId,
    ownerGeneration: owner.generation,
    icons,
    cloudIds: new Set(parsed.cloudIds),
  };
  if (prefs && samePrefs(prefs, next)) return false;
  prefs = next;
  return true;
}

function samePrefs(a: MenubarDeviceIconPrefsState, b: MenubarDeviceIconPrefsState): boolean {
  if (a.dataOwnerId !== b.dataOwnerId || a.ownerGeneration !== b.ownerGeneration) return false;
  if (a.icons.size !== b.icons.size || a.cloudIds.size !== b.cloudIds.size) return false;
  for (const [id, icon] of a.icons) if (b.icons.get(id) !== icon) return false;
  for (const id of a.cloudIds) if (!b.cloudIds.has(id)) return false;
  return true;
}

export function menubarDeviceIconPrefs(owner: MenubarDeviceIconOwner): MenubarDeviceIconPrefsState | null {
  if (!prefs || prefs.dataOwnerId !== owner.dataOwnerId || prefs.ownerGeneration !== owner.generation) return null;
  return prefs;
}

export function resetMenubarDeviceIconPrefsForTests(): void {
  prefs = null;
}

export interface MenubarDeviceIconSource {
  deviceId: string;
  platform: string | null;
  modelLabel?: string | null;
  osVersion?: string | null;
  name?: string | null;
  app?: string | null;
}

export interface MenubarResolvedDeviceIcon {
  key: string;
  value: string;
}

const presetDocuments = new Map<DevicePresetIcon, string | null>();

function presetIcon(preset: DevicePresetIcon): MenubarResolvedDeviceIcon | null {
  if (preset === 'cindy') return { key: 'preset:cindy', value: MENUBAR_CINDY_LOGO };
  let document = presetDocuments.get(preset);
  if (document === undefined) {
    document = devicePresetGlyphDocument(preset);
    presetDocuments.set(preset, document);
  }
  return document ? { key: `preset:${preset}`, value: document } : null;
}

export function resolveMenubarDeviceIcon(
  source: MenubarDeviceIconSource,
  choices: MenubarDeviceIconPrefsState | null,
  privacy: boolean,
): MenubarResolvedDeviceIcon | null {
  const custom = choices?.icons.get(source.deviceId) ?? null;
  if (custom && isDeviceCustomImage(custom)) {
    if (!privacy) return { key: `image:${source.deviceId}`, value: custom };
  } else if (custom) {
    const chosen = presetIcon(custom);
    if (chosen) return chosen;
  }
  const auto = resolveAutoDevicePreset({
    platform: source.platform,
    isMobile: isMobilePlatform(source.platform),
    isCloudHost: isCloudDeviceId(source.deviceId) || (choices?.cloudIds.has(source.deviceId) ?? false),
    modelLabel: source.modelLabel,
    osVersion: source.osVersion,
    name: source.name,
    app: source.app,
  });
  const automatic = auto ? presetIcon(auto) : null;
  if (automatic) return automatic;
  const system = platformGlyphKind(source.platform);
  return system ? { key: `platform:${system}`, value: platformGlyphDocument(system) } : null;
}
