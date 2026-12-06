import path from 'node:path';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { normalizeInputDeviceBotAction } from '../../shared/inputDevices.js';
import {
  cloneXboxGamepadBinding,
  createXboxGamepadDefaultLayout,
  createXboxGamepadDefaultSettings,
  GAMEPAD_FAMILIES,
  type GamepadFamily,
  isXboxGamepadBinding,
  isXboxGamepadStickMode,
  XBOX_GAMEPAD_BUTTON_IDS,
  XBOX_GAMEPAD_STICK_DIRECTIONS,
  XBOX_GAMEPAD_STICK_IDS,
  type XboxGamepadLayout,
  type XboxGamepadSettings,
  type XboxGamepadSettingsPatch,
  type XboxGamepadStickBinding,
} from '../../shared/xboxGamepad.js';
import { xboxGamepadLayoutOverrides } from './layoutOverride.js';

import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields, isSettingBoolean } from '../maker-host/settings-inspection.js';

function validateInspectionRaw(raw: Record<string, unknown>): void {
  const binding = (value: unknown) => value === null || isXboxGamepadBinding(value);
  validateOptionalSettingsFields(raw, { deviceEnabled: isSettingBoolean, layout: isSettingsRecord });
  if (!isSettingsRecord(raw.layout)) return;
  validateOptionalSettingsFields(raw.layout, { version: value => value === 1, buttons: isSettingsRecord, sticks: isSettingsRecord });
  if (isSettingsRecord(raw.layout.buttons)) validateOptionalSettingsFields(raw.layout.buttons, Object.fromEntries(XBOX_GAMEPAD_BUTTON_IDS.map(key => [key, binding])));
  if (isSettingsRecord(raw.layout.sticks)) for (const stick of XBOX_GAMEPAD_STICK_IDS) {
    const value = raw.layout.sticks[stick];
    if (value === undefined) continue;
    if (!isSettingsRecord(value)) throw new Error('invalid stick');
    validateOptionalSettingsFields(value, { mode: isXboxGamepadStickMode, directions: isSettingsRecord });
    if (isSettingsRecord(value.directions)) validateOptionalSettingsFields(value.directions, Object.fromEntries(XBOX_GAMEPAD_STICK_DIRECTIONS.map(key => [key, binding])));
  }
}

/** Preferences, not driver/device availability. Does not initialize hardware. */
export function inspectXboxGamepadSettings(ownerRoot: string, family: GamepadFamily) {
  return inspectSettingsJson(path.join(ownerRoot, settingsFileName(family)), raw => { validateInspectionRaw(raw); return normalizeSettings(raw); }, 64 * 1024);
}

const log = desktopMakerLogger.child('xbox-gamepad-settings-store');

function settingsFileName(family: GamepadFamily): string {
  return family === 'xbox' ? 'xbox-gamepad-settings.json' : `${family}-gamepad-settings.json`;
}

function normalizeStick(raw: unknown, fallback: XboxGamepadStickBinding): XboxGamepadStickBinding {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
  const value = raw as Record<string, unknown>;
  const directionsRaw =
    value.directions && typeof value.directions === 'object' && !Array.isArray(value.directions)
      ? (value.directions as Record<string, unknown>)
      : {};
  return {
    mode: isXboxGamepadStickMode(value.mode) ? value.mode : fallback.mode,
    directions: Object.fromEntries(
      XBOX_GAMEPAD_STICK_DIRECTIONS.map((direction) => {
        if (!Object.prototype.hasOwnProperty.call(directionsRaw, direction)) {
          return [direction, cloneXboxGamepadBinding(fallback.directions[direction])];
        }
        const rawDirection = directionsRaw[direction];
        if (rawDirection === null) return [direction, null];
        const binding = cloneXboxGamepadBinding(
          isXboxGamepadBinding(rawDirection) ? rawDirection : fallback.directions[direction],
        );
        return [
          direction,
          binding?.type === 'voice' || binding?.type === 'bot' ? null : binding,
        ];
      }),
    ) as XboxGamepadStickBinding['directions'],
  };
}

function normalizeLayout(raw: unknown): XboxGamepadLayout {
  const defaults = createXboxGamepadDefaultLayout();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const value = raw as Record<string, unknown>;
  const buttonsRaw =
    value.buttons && typeof value.buttons === 'object' && !Array.isArray(value.buttons)
      ? (value.buttons as Record<string, unknown>)
      : {};
  const sticksRaw =
    value.sticks && typeof value.sticks === 'object' && !Array.isArray(value.sticks)
      ? (value.sticks as Record<string, unknown>)
      : {};
  return {
    version: 1,
    buttons: Object.fromEntries(
      XBOX_GAMEPAD_BUTTON_IDS.map((id) => [
        id,
        buttonsRaw[id] === null
          ? null
          : isXboxGamepadBinding(buttonsRaw[id])
            ? buttonsRaw[id].type === 'bot'
              ? normalizeInputDeviceBotAction(buttonsRaw[id])
              : cloneXboxGamepadBinding(buttonsRaw[id])
            : cloneXboxGamepadBinding(defaults.buttons[id]),
      ]),
    ) as XboxGamepadLayout['buttons'],
    sticks: Object.fromEntries(
      XBOX_GAMEPAD_STICK_IDS.map((id) => [id, normalizeStick(sticksRaw[id], defaults.sticks[id])]),
    ) as XboxGamepadLayout['sticks'],
  };
}

function normalizeSettings(raw: unknown): XboxGamepadSettings {
  const defaults = createXboxGamepadDefaultSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const value = raw as Record<string, unknown>;
  return {
    deviceEnabled: typeof value.deviceEnabled === 'boolean' ? value.deviceEnabled : defaults.deviceEnabled,
    layout: normalizeLayout(value.layout),
  };
}

function createStore(family: GamepadFamily) {
  return createOverrideSettingsFile<XboxGamepadSettings>({
    filePath: () => ownerScopedUserDataPath(settingsFileName(family)),
    defaults: createXboxGamepadDefaultSettings,
    normalize: normalizeSettings,
    mergeOverrides: ({ patch, next, defaults, overrides }) => {
      const nextOverrides = { ...overrides };
      if ('deviceEnabled' in patch) {
        if (next.deviceEnabled === defaults.deviceEnabled) delete nextOverrides.deviceEnabled;
        else nextOverrides.deviceEnabled = next.deviceEnabled;
      }
      if ('layout' in patch) {
        const layout = xboxGamepadLayoutOverrides(next.layout, defaults.layout);
        if (layout) nextOverrides.layout = layout;
        else delete nextOverrides.layout;
      }
      return nextOverrides;
    },
    log,
    label: `${family} gamepad`,
    scopeKey: activeOwnerScopeKey,
    maxBytes: 64 * 1024,
  });
}

const stores = Object.fromEntries(
  GAMEPAD_FAMILIES.map((family) => [family, createStore(family)]),
) as Record<GamepadFamily, ReturnType<typeof createStore>>;

export function readXboxGamepadSettings(family: GamepadFamily = 'xbox'): XboxGamepadSettings {
  const store = stores[family];
  store.invalidateIfChanged();
  return store.read();
}

export function writeXboxGamepadSettingsPatch(
  family: GamepadFamily,
  patch: XboxGamepadSettingsPatch,
): XboxGamepadSettings {
  const store = stores[family];
  store.writePatch(patch);
  log.info('Xbox gamepad settings written', { family, keys: Object.keys(patch) });
  return store.read();
}

export function resetXboxGamepadSettings(family: GamepadFamily = 'xbox'): XboxGamepadSettings {
  const store = stores[family];
  const keepEnabled = store.read().deviceEnabled;
  store.reset();
  log.info('Xbox gamepad settings reset', { family });
  if (keepEnabled) return writeXboxGamepadSettingsPatch(family, { deviceEnabled: true });
  return store.read();
}

export function readAllGamepadSettings(): Record<GamepadFamily, XboxGamepadSettings> {
  return Object.fromEntries(
    GAMEPAD_FAMILIES.map((family) => [family, readXboxGamepadSettings(family)]),
  ) as Record<GamepadFamily, XboxGamepadSettings>;
}
