/**
 * The user's device icon choices, as the main window hands them to the quota panel.
 *
 * Custom icons and the known official cloud hosts live in the renderer's per-account storage
 * (`deviceIconStore`); the panel is drawn by main (macOS menu bar helper, Windows tray card), so the
 * main window pushes them whenever they change and main checks them again before using them.
 */

import { isDataOwnerPushStamp, type DataOwnerPushStamp } from './dataOwnerPush.js';
import {
  DEVICE_CUSTOM_ICON_MAX_DEVICES,
  isValidDeviceCustomIcon,
  type DeviceCustomIcon,
} from './deviceIconPresets.js';

export const MENUBAR_DEVICE_ICON_PREFS_CHANNEL = 'menubar:set-device-icon-prefs';

export interface MenubarDeviceIconPrefs extends DataOwnerPushStamp {
  /** The user's icon per device ID: a preset or a 48×48 PNG data URL. */
  icons: Record<string, DeviceCustomIcon>;
  /** Device IDs known to be official cloud hosts, which show the Cindy mark by default. */
  cloudIds: string[];
}

const MAX_DEVICE_ID_LENGTH = 256;

function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_DEVICE_ID_LENGTH;
}

/** The checked prefs, or null when anything in them is malformed or over the stored limits. */
export function parseMenubarDeviceIconPrefs(value: unknown): MenubarDeviceIconPrefs | null {
  if (!isDataOwnerPushStamp(value)) return null;
  const { icons, cloudIds } = value as { icons?: unknown; cloudIds?: unknown };
  if (!icons || typeof icons !== 'object' || Array.isArray(icons)) return null;
  const entries = Object.entries(icons as Record<string, unknown>);
  if (entries.length > DEVICE_CUSTOM_ICON_MAX_DEVICES) return null;
  if (!entries.every(([id, icon]) => isDeviceId(id) && isValidDeviceCustomIcon(icon))) return null;
  if (!Array.isArray(cloudIds) || cloudIds.length > DEVICE_CUSTOM_ICON_MAX_DEVICES) return null;
  if (!cloudIds.every(isDeviceId)) return null;
  return {
    dataOwnerId: value.dataOwnerId,
    ownerGeneration: value.ownerGeneration,
    icons: Object.fromEntries(entries) as Record<string, DeviceCustomIcon>,
    cloudIds: [...cloudIds],
  };
}
