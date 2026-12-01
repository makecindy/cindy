import { validateAdditionalSettingsOverrides } from '../shared/settingsEditableCatalog.js';
/**
 * window-behavior-settings-store —— main 进程对窗口交互行为开关的持久化。
 *
 * File: <userData>/window-behavior-settings.json
 *
 * Defaults:
 *  - swallowActivationClick: false (首次点击直接透传,双屏用户默认更顺手;
 *    这是相对 PR #446 / macOS 原生 acceptFirstMouse:false 的行为变更,想要
 *    防误触的用户需在设置里显式打开)
 *  - windowsCloseBehavior: null (Windows 首次关闭时弹窗询问,选择后持久化)
 *  - linuxCloseBehavior: null (Linux 首次关闭时弹窗询问,选择后持久化)
 *  - awayGuard: false (macOS「离开时继续工作」;开启后由 remote-desktop/awayGuard 执行)
 *  - awayGuardDelaySeconds: null (离开多久后遮住;null 跟随系统熄屏时间)
 *
 * swallowActivationClick 仍由 renderer localStorage 承担运行时事实标准,main
 * 侧文件只供下次创建 BrowserWindow 时读取。平台关闭行为则完全由 main 侧
 * 持久化与执行,renderer 通过 IPC 读写同一份状态。
 */

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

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
  /** 'default' | 'custom' | 'wallpaper:<id>'; local cover artwork. */
  privacyScreenImage: string;
  /** Active cindy-media URL; empty for the bundled default. */
  privacyScreenImageUrl: string;
  /** Last imported image, kept referenced while the user switches between choices. */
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
  return path.join(app.getPath('userData'), 'window-behavior-settings.json');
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
});

export function readWindowBehaviorSettings(): WindowBehaviorSettings {
  return store.read();
}

export function writeSwallowActivationClick(swallowActivationClick: boolean): void {
  store.writePatch({ swallowActivationClick });
  log.info('window-behavior setting written', { swallowActivationClick });
}

export function writeWindowsCloseBehavior(windowsCloseBehavior: WindowsCloseBehavior): void {
  store.writePatch({ windowsCloseBehavior });
  log.info('Windows close behavior written', { windowsCloseBehavior });
}

export function writeLinuxCloseBehavior(linuxCloseBehavior: LinuxCloseBehavior): void {
  store.writePatch({ linuxCloseBehavior });
  log.info('Linux close behavior written', { linuxCloseBehavior });
}

export function writeAwayGuard(awayGuard: boolean): void {
  store.writePatch({ awayGuard });
  log.info('away guard setting written', { awayGuard });
}

export function writeAwayGuardDelay(awayGuardDelaySeconds: AwayGuardDelaySeconds | null): void {
  store.writePatch({ awayGuardDelaySeconds });
  log.info('away guard delay written', { awayGuardDelaySeconds });
}

/** Cover artwork is local media, like the away guard switch itself. */
export async function writePrivacyScreenImage(image: PrivacyScreenImage, url: string): Promise<void> {
  // Another Cindy instance may share this userData; merge into its latest disk state.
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

/**
 * Recycling reads references from disk, not the normalized snapshot: a corrupt or
 * unreadable preferences file must defer cleanup instead of making its media look
 * unreferenced (the same contract as custom-wallpaper-settings.ts).
 */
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

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
// The away guard needs this computer's own Accessibility grant, like remote desktop,
// so neither the toggle nor its per-computer delay is copied over.
export const windowBehaviorPortableSettings = portableOverrideSettings(store, {
  omitKeys: [
    'awayGuard',
    'awayGuardDelaySeconds',
    'privacyScreenImage',
    'privacyScreenImageUrl',
    'privacyScreenCustomImageUrl',
  ],
});
/** Internal Host settings adapter; no new IPC or persistence location. */
export function getWindowBehaviorSettingsStore() { return store; }
