import { validateAdditionalSettingsOverrides } from '../shared/settingsEditableCatalog.js';

import { app } from 'electron';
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
  isAwayGuardAppearance,
  isAwayGuardCustomImageFileName,
  isAwayGuardDelaySeconds,
  type AwayGuardAppearance,
  type AwayGuardDelaySeconds,
} from '../shared/awayGuard.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './maker-host/settings-inspection.js';

const log = desktopMakerLogger.child('window-behavior-settings-store');

export function inspectWindowBehaviorSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      swallowActivationClick: isSettingBoolean,
      windowsCloseBehavior: (value) => value === null || isWindowsCloseBehavior(value),
      linuxCloseBehavior: (value) => value === null || isLinuxCloseBehavior(value),
      awayGuard: isSettingBoolean,
      awayGuardAppearance: isAwayGuardAppearance,
      awayGuardCustomImage: (value) => value === null || isAwayGuardCustomImageFileName(value),
      awayGuardDelaySeconds: (value) => value === null || isAwayGuardDelaySeconds(value),
    }),
  });
}

export interface WindowBehaviorSettings {
  swallowActivationClick: boolean;
  windowsCloseBehavior: WindowsCloseBehavior | null;
  linuxCloseBehavior: LinuxCloseBehavior | null;
  awayGuard: boolean;
  awayGuardAppearance: AwayGuardAppearance;
  awayGuardCustomImage: string | null;
  awayGuardDelaySeconds: AwayGuardDelaySeconds | null;
}

const DEFAULTS: WindowBehaviorSettings = {
  swallowActivationClick: false,
  windowsCloseBehavior: null,
  linuxCloseBehavior: null,
  awayGuard: false,
  awayGuardAppearance: 'default',
  awayGuardCustomImage: null,
  awayGuardDelaySeconds: null,
};

function settingsFilePath(): string {
  return path.join(resolveBusinessUserDataDir(app.getPath('userData')), 'window-behavior-settings.json');
}

function normalize(raw: unknown): WindowBehaviorSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  const awayGuardAppearance = isAwayGuardAppearance(r.awayGuardAppearance)
    ? r.awayGuardAppearance
    : DEFAULTS.awayGuardAppearance;
  const awayGuardCustomImage = isAwayGuardCustomImageFileName(r.awayGuardCustomImage)
    ? r.awayGuardCustomImage
    : DEFAULTS.awayGuardCustomImage;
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
    awayGuardAppearance:
      awayGuardAppearance === 'custom' && !awayGuardCustomImage
        ? DEFAULTS.awayGuardAppearance
        : awayGuardAppearance,
    awayGuardCustomImage,
    awayGuardDelaySeconds: isAwayGuardDelaySeconds(r.awayGuardDelaySeconds)
      ? r.awayGuardDelaySeconds
      : DEFAULTS.awayGuardDelaySeconds,
  };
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

export function writeAwayGuardAppearance(awayGuardAppearance: AwayGuardAppearance): void {
  store.writePatch({ awayGuardAppearance });
  log.info('away guard appearance written', { awayGuardAppearance });
}

export function writeAwayGuardCustomImage(
  awayGuardCustomImage: string | null,
  awayGuardAppearance: AwayGuardAppearance,
): void {
  store.writePatch({ awayGuardAppearance, awayGuardCustomImage });
  log.info('away guard custom image written', {
    awayGuardAppearance,
    hasCustomImage: awayGuardCustomImage !== null,
  });
}

export function writeAwayGuardDelay(awayGuardDelaySeconds: AwayGuardDelaySeconds | null): void {
  store.writePatch({ awayGuardDelaySeconds });
  log.info('away guard delay written', { awayGuardDelaySeconds });
}

export const __testing = { normalize };

export const windowBehaviorPortableSettings = portableOverrideSettings(store, {
  omitKeys: ['awayGuard', 'awayGuardAppearance', 'awayGuardCustomImage', 'awayGuardDelaySeconds'],
});
export function getWindowBehaviorSettingsStore() { return store; }
