import { validateAdditionalSettingsOverrides } from '../shared/settingsEditableCatalog.js';

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import { createOverrideSettingsFile, portableOverrideSettings } from './maker-host/override-settings-file.js';
import {
  isLinuxCloseBehavior,
  isWindowsCloseBehavior,
  type LinuxCloseBehavior,
  type WindowsCloseBehavior,
} from '../shared/windowBehavior.js';
import {
  formatPrivacyScreenImage,
  isAwayGuardDelaySeconds,
  isPrivacyScreenWallpaper,
  normalizePrivacyScreenImageUrl,
  type AwayGuardDelaySeconds,
  type PrivacyScreenImage,
} from '../shared/awayGuard.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './maker-host/settings-inspection.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const log = desktopMakerLogger.child('window-behavior-settings-store');
const MAX_REFERENCE_BYTES = 64 * 1024;

export function inspectWindowBehaviorSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      swallowActivationClick: isSettingBoolean,
      windowsCloseBehavior: (value) => value === null || isWindowsCloseBehavior(value),
      linuxCloseBehavior: (value) => value === null || isLinuxCloseBehavior(value),
      awayGuard: isSettingBoolean,
      awayGuardDelaySeconds: (value) => value === null || isAwayGuardDelaySeconds(value),
      privacyScreenImage: isPrivacyScreenImageSetting,
      privacyScreenImageUrl: (value) => normalizePrivacyScreenImageUrl(value) === value,
      privacyScreenCustomImageUrl: (value) => normalizePrivacyScreenImageUrl(value) === value,
    }),
  });
}

export interface WindowBehaviorSettings {
  swallowActivationClick: boolean;
  windowsCloseBehavior: WindowsCloseBehavior | null;
  linuxCloseBehavior: LinuxCloseBehavior | null;
  awayGuard: boolean;
  awayGuardDelaySeconds: AwayGuardDelaySeconds | null;
  privacyScreenImage: string;
  privacyScreenImageUrl: string;
  privacyScreenCustomImageUrl: string;
}

const DEFAULTS: WindowBehaviorSettings = {
  swallowActivationClick: false,
  windowsCloseBehavior: null,
  linuxCloseBehavior: null,
  awayGuard: false,
  awayGuardDelaySeconds: null,
  privacyScreenImage: 'default',
  privacyScreenImageUrl: '',
  privacyScreenCustomImageUrl: '',
};

function settingsFilePath(): string {
  return path.join(resolveBusinessUserDataDir(app.getPath('userData')), 'window-behavior-settings.json');
}

function normalize(raw: unknown): WindowBehaviorSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    swallowActivationClick:
      typeof r.swallowActivationClick === 'boolean'
        ? r.swallowActivationClick
        : DEFAULTS.swallowActivationClick,
    windowsCloseBehavior: isWindowsCloseBehavior(r.windowsCloseBehavior)
      ? r.windowsCloseBehavior
      : DEFAULTS.windowsCloseBehavior,
    linuxCloseBehavior: isLinuxCloseBehavior(r.linuxCloseBehavior)
      ? r.linuxCloseBehavior
      : DEFAULTS.linuxCloseBehavior,
    awayGuard: typeof r.awayGuard === 'boolean' ? r.awayGuard : DEFAULTS.awayGuard,
    awayGuardDelaySeconds: isAwayGuardDelaySeconds(r.awayGuardDelaySeconds)
      ? r.awayGuardDelaySeconds
      : DEFAULTS.awayGuardDelaySeconds,
    privacyScreenImage: isPrivacyScreenImageSetting(r.privacyScreenImage)
      ? r.privacyScreenImage
      : DEFAULTS.privacyScreenImage,
    privacyScreenImageUrl: normalizePrivacyScreenImageUrl(r.privacyScreenImageUrl),
    privacyScreenCustomImageUrl: normalizePrivacyScreenImageUrl(r.privacyScreenCustomImageUrl),
  };
}

function isPrivacyScreenImageSetting(value: unknown): value is string {
  if (value === 'default' || value === 'custom') return true;
  return (
    typeof value === 'string' &&
    value.startsWith('wallpaper:') &&
    isPrivacyScreenWallpaper(value.slice('wallpaper:'.length))
  );
}

const store = createOverrideSettingsFile<WindowBehaviorSettings>({
  validateOverrides: raw => validateAdditionalSettingsOverrides('linuxWindow', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'window-behavior',
  preserveUnreadableFile: true,
});

export function readWindowBehaviorSettings(): WindowBehaviorSettings {
  return store.read();
}

export function readWindowBehaviorSettingsStrict(): WindowBehaviorSettings {
  return store.readStrict();
}

export async function writeSwallowActivationClick(swallowActivationClick: boolean): Promise<void> {
  await store.writePatchAtomic({ swallowActivationClick });
  log.info('window-behavior setting written', { swallowActivationClick });
}

export async function writeWindowsCloseBehavior(
  windowsCloseBehavior: WindowsCloseBehavior,
): Promise<void> {
  await store.writePatchAtomic({ windowsCloseBehavior });
  log.info('Windows close behavior written', { windowsCloseBehavior });
}

export async function writeLinuxCloseBehavior(
  linuxCloseBehavior: LinuxCloseBehavior,
): Promise<void> {
  await store.writePatchAtomic({ linuxCloseBehavior });
  log.info('Linux close behavior written', { linuxCloseBehavior });
}

export async function writeAwayGuard(awayGuard: boolean): Promise<void> {
  await store.writePatchAtomic({ awayGuard });
  log.info('away guard setting written', { awayGuard });
}

export async function writeAwayGuardDelay(
  awayGuardDelaySeconds: AwayGuardDelaySeconds | null,
): Promise<void> {
  await store.writePatchAtomic({ awayGuardDelaySeconds });
  log.info('away guard delay written', { awayGuardDelaySeconds });
}

export async function writePrivacyScreenImage(image: PrivacyScreenImage, url: string): Promise<void> {
  await store.writePatchAtomic({
    privacyScreenImage: formatPrivacyScreenImage(image),
    privacyScreenImageUrl: normalizePrivacyScreenImageUrl(url),
  });
  log.info('privacy screen image written', { image: formatPrivacyScreenImage(image) });
}

export async function writePrivacyScreenCustomImage(url: string): Promise<void> {
  const normalized = normalizePrivacyScreenImageUrl(url);
  await store.writePatchAtomic({
    privacyScreenImage: 'custom',
    privacyScreenImageUrl: normalized,
    privacyScreenCustomImageUrl: normalized,
  });
  log.info('privacy screen custom image written');
}

export function readPrivacyScreenImageReferences(): string[] {
  let exists = true;
  try {
    fs.lstatSync(settingsFilePath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    exists = false;
  }
  if (!exists) return [];
  const bytes = readBoundedFileNoFollowSync(settingsFilePath(), MAX_REFERENCE_BYTES);
  if (!bytes) throw new Error('Cannot read privacy screen image references');
  const raw: unknown = JSON.parse(bytes.toString('utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid privacy screen image references');
  const record = raw as Record<string, unknown>;
  return [record.privacyScreenImageUrl, record.privacyScreenCustomImageUrl]
    .map((value) => {
      const url = normalizePrivacyScreenImageUrl(value);
      if (value !== undefined && value !== '' && !url)
        throw new Error('Invalid privacy screen image reference');
      return url;
    })
    .filter(Boolean);
}

export const __testing = { normalize };

export const windowBehaviorPortableSettings = portableOverrideSettings(store, {
  omitKeys: [
    'awayGuard',
    'awayGuardDelaySeconds',
    'privacyScreenImage',
    'privacyScreenImageUrl',
    'privacyScreenCustomImageUrl',
  ],
});
export function getWindowBehaviorSettingsStore() { return store; }
