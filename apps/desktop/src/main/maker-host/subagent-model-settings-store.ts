import {
  SUBAGENT_MODEL_SETTINGS_DEFAULTS,
  normalizeSubagentModelId,
  type SubagentModelSettings,
  type SubagentModelSettingsPatch,
} from '../../shared/subagentModelSettings.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';

import path from 'node:path';
import { isValidSubagentModelIdInput } from '../../shared/subagentModelSettings.js';
import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';

const log = desktopMakerLogger.child('subagent-model-settings-store');

export function inspectSubagentModelSettings(ownerRoot: string) {
  return inspectSettingsFile({ filePath: () => path.join(ownerRoot, 'subagent-model-settings.json'),
    defaults: SUBAGENT_MODEL_SETTINGS_DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      claudeCode: isValidSubagentModelIdInput, claudeCodeProviderId: isValidSubagentModelIdInput,
      codexSmartSubagentRouting: isSettingBoolean,
    }),
  });
}

function settingsFilePath(): string {
  return ownerScopedUserDataPath('subagent-model-settings.json');
}

function normalize(raw: unknown): SubagentModelSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...SUBAGENT_MODEL_SETTINGS_DEFAULTS };
  }
  const input = raw as Record<string, unknown>;
  const claudeCode = normalizeSubagentModelId(input.claudeCode);
  return {
    claudeCode,
    claudeCodeProviderId:
      claudeCode === null ? null : normalizeSubagentModelId(input.claudeCodeProviderId),
    codexSmartSubagentRouting: input.codexSmartSubagentRouting === true,
  };
}

const ACTIVE_KEYS = new Set<keyof SubagentModelSettings>([
  'claudeCode',
  'claudeCodeProviderId',
  'codexSmartSubagentRouting',
]);

const store = createOverrideSettingsFile<SubagentModelSettings>({
  validateOverrides: raw => validateOptionalSettingsFields(raw, {
    claudeCode: isValidSubagentModelIdInput, claudeCodeProviderId: isValidSubagentModelIdInput,
    codexSmartSubagentRouting: isSettingBoolean,
  }),
  filePath: settingsFilePath,
  defaults: SUBAGENT_MODEL_SETTINGS_DEFAULTS,
  normalize,
  mergeOverrides: ({ patch, next, defaults, overrides }) => {
    const activeOverrides = Object.fromEntries(
      Object.entries(overrides).filter(([key]) =>
        ACTIVE_KEYS.has(key as keyof SubagentModelSettings),
      ),
    );
    for (const key of Object.keys(patch) as Array<keyof SubagentModelSettings>) {
      if (next[key] === defaults[key]) delete activeOverrides[key];
      else activeOverrides[key] = next[key];
    }
    return activeOverrides;
  },
  log,
  label: 'subagent model',
});

export function readSubagentModelSettings(): SubagentModelSettings {
  store.invalidateIfChanged();
  return store.read();
}

export function readSubagentModelSettingsState(): OverrideSettingsState<SubagentModelSettings> {
  store.invalidateIfChanged();
  const state = store.readState();
  const orphanPatch: SubagentModelSettingsPatch = {};
  if (state.value.claudeCode === null && state.customizedKeys.includes('claudeCodeProviderId')) {
    orphanPatch.claudeCodeProviderId = null;
  }
  const hasRetiredCodexKey = state.customizedKeys.some(
    (key) => !ACTIVE_KEYS.has(key as keyof SubagentModelSettings),
  );
  if (Object.keys(orphanPatch).length > 0 || hasRetiredCodexKey) {
    store.writePatch(orphanPatch);
    return store.readState();
  }
  return state;
}

export function writeSubagentModelSettingsPatch(patch: SubagentModelSettingsPatch): void {
  store.invalidateIfChanged();
  store.writePatch(patch);
  log.info('subagent model settings written', {
    customizedKeys: store.readState().customizedKeys,
  });
}

export function resetSubagentModelSettings(): SubagentModelSettings {
  store.invalidateIfChanged();
  return store.reset();
}

export const __testing = { normalize };

export const subagentModelPortableSettings = portableOverrideSettings(store);
export function getSubagentModelSettingsStore() { return store; }
