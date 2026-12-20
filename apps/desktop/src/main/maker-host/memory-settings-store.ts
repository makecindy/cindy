import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';

import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import { hasCommittedOwner, ownerScopedPath } from '../ownerContext.js';
import { userDataPath } from '../userDataPath.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';
import { inspectSettingsJson } from './inspect-settings-json.js';

const log = desktopMakerLogger.child('memory-settings-store');

export function inspectMemorySettings(ownerRoot: string) {
  return inspectSettingsFile({ filePath: () => settingsFilePath(ownerRoot), defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      maker: isSettingBoolean, claudeCode: isSettingBoolean, codex: isSettingBoolean,
    }),
  });
}

export interface MemorySettings {
  maker: boolean;
  claudeCode: boolean;
  codex: boolean;
  pi?: boolean;
}

const DEFAULTS: MemorySettings = {
  maker: true,
  claudeCode: true,
  codex: true,
};

export const MEMORY_SETTINGS_KEYS = ['maker', 'claudeCode', 'codex', 'pi'] as const;
export const LEGACY_MAKER_MIGRATION_KEY = 'legacyMakerMigrationOwner';
type MemorySettingsFile = MemorySettings & { [LEGACY_MAKER_MIGRATION_KEY]?: string };

export function inspectMemorySettingsForHost(ownerRoot: string) {
  return inspectSettingsJson(settingsFilePath(ownerRoot), (raw) => {
    validateAdditionalSettingsOverrides('memory', raw);
    return memorySettingsPublicState({
      value: normalize(raw),
      defaults: { ...DEFAULTS },
      customizedKeys: Object.keys(raw),
      isCustomized: false,
    });
  }, 64 * 1024);
}

export function memorySettingsPublicState(state: OverrideSettingsState<MemorySettings>): OverrideSettingsState<MemorySettings> {
  const customizedKeys = state.customizedKeys.filter(key => Object.hasOwn(DEFAULTS, key));
  return { value: state.value, defaults: state.defaults, customizedKeys, isCustomized: customizedKeys.length > 0 };
}

function settingsFilePath(rootPath?: string): string {
  return rootPath ? path.join(rootPath, 'memory-settings.json') : userDataPath('memory-settings.json');
}

function normalize(raw: unknown): MemorySettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    maker: typeof r.maker === 'boolean' ? r.maker : DEFAULTS.maker,
    claudeCode: typeof r.claudeCode === 'boolean' ? r.claudeCode : DEFAULTS.claudeCode,
    codex: typeof r.codex === 'boolean' ? r.codex : DEFAULTS.codex,
  };
}

const stores = new Map<string, ReturnType<typeof createOverrideSettingsFile<MemorySettingsFile>>>();

function currentStore(rootPath?: string) {
  const ownerRoot = rootPath ?? (hasCommittedOwner() ? ownerScopedPath() : null);
  const key = ownerRoot ?? '<global>';
  let current = stores.get(key);
  if (!current) {
    current = createOverrideSettingsFile<MemorySettingsFile>({
      validateOverrides: raw => validateAdditionalSettingsOverrides('memory', raw),
      filePath: () => settingsFilePath(ownerRoot ?? undefined),
      defaults: DEFAULTS,
      normalize,
      log,
      label: 'memory',
    });
    stores.set(key, current);
  }
  return current;
}

export function readMemorySettings(options?: { rootPath?: string }): MemorySettings {
  return currentStore(options?.rootPath).read();
}

export function readMemorySettingsState(): OverrideSettingsState<MemorySettings> {
  return memorySettingsPublicState(currentStore().readState());
}

export function writeMemorySetting<K extends Exclude<keyof MemorySettings, 'pi'>>(
  key: K,
  value: MemorySettings[K],
  options?: { preserveDefault?: boolean },
): OverrideSettingsState<MemorySettings> {
  currentStore().writePatch({ [key]: value } as Partial<MemorySettings>, {
    preserveDefaults: options?.preserveDefault === true,
  });
  log.info('memory setting written', { key, value });
  return readMemorySettingsState();
}

export function preserveLegacyMakerMemoryDisabled(
  legacyRendererValue: boolean | null,
): MemorySettings {
  const state = readMemorySettingsState();
  if (state.customizedKeys.includes('maker')) return state.value;
  if (legacyRendererValue === true) {
    return writeMemorySetting('maker', true, { preserveDefault: true }).value;
  }
  if (legacyRendererValue === false) {
    return writeMemorySetting('maker', false).value;
  }
  return state.value;
}

export function resetMemorySettings(): MemorySettings {
  return currentStore().reset();
}

export function memoryPortableSettingsFor(ownerRoot?: string) {
  return portableOverrideSettings(() => {
    const store = currentStore(ownerRoot);
    store.invalidateIfChanged();
    return store;
  });
}

export const memoryPortableSettings = memoryPortableSettingsFor();
export function getMemorySettingsStore(ownerRoot?: string) { return currentStore(ownerRoot); }
