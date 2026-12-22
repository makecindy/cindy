import {
  TRANSLATION_RELAY_SETTINGS_DEFAULTS,
  isValidTranslationRelayModelInput,
  isValidTranslationRelayTargetLanguage,
  normalizeTranslationRelaySettings,
  type TranslationRelaySettings,
  type TranslationRelaySettingsPatch,
  type TranslationRelaySettingsState,
} from '../../shared/translationRelaySettings.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface TranslationRelaySettingsStorePorts {
  preserveUnreadableFile?: boolean;
  assertWritable?(): void;
}

export function parseTranslationRelaySettingsPatch(raw: unknown): TranslationRelaySettingsPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'Translation relay settings patch must be an object');
  }
  const input = raw as Record<string, unknown>;
  const patch: TranslationRelaySettingsPatch = {};
  for (const key of Object.keys(input)) {
    if (key !== 'enabled' && key !== 'targetLanguage' && key !== 'model') {
      throwIpcError('INVALID_PARAMS', `Unknown translation relay setting: ${key}`);
    }
  }
  if ('enabled' in input) {
    if (typeof input.enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
    }
    patch.enabled = input.enabled;
  }
  if ('targetLanguage' in input) {
    if (!isValidTranslationRelayTargetLanguage(input.targetLanguage)) {
      throwIpcError('INVALID_PARAMS', 'targetLanguage is not a supported target language');
    }
    patch.targetLanguage = input.targetLanguage;
  }
  if ('model' in input) {
    if (!isValidTranslationRelayModelInput(input.model)) {
      throwIpcError('INVALID_PARAMS', 'model must be empty or a valid auxiliary model reference');
    }
    patch.model = input.model;
  }
  return patch;
}

export function createTranslationRelaySettingsStore(
  ports: TranslationRelaySettingsStorePorts = {},
) {
  const log = desktopMakerLogger.child('translation-relay-settings-store');

  const store = createOverrideSettingsFile<TranslationRelaySettings>({
    label: 'translation-relay-settings',
    filePath: () => ownerScopedUserDataPath('translation-relay-settings.json'),
    scopeKey: () => activeOwnerScopeKey(),
    defaults: TRANSLATION_RELAY_SETTINGS_DEFAULTS,
    log,
    preserveUnreadableFile: ports.preserveUnreadableFile,
    normalize: (raw) => normalizeTranslationRelaySettings(raw),
  });

  function toState(state: OverrideSettingsState<TranslationRelaySettings>): TranslationRelaySettingsState {
    return {
      ...state.value,
      isCustomized: state.isCustomized,
      customizedKeys: state.customizedKeys,
      defaults: state.defaults,
    };
  }

  function readTranslationRelaySettings(): TranslationRelaySettings {
    return store.read();
  }

  function readTranslationRelaySettingsState(): TranslationRelaySettingsState {
    return toState(store.readState());
  }

  async function writeTranslationRelaySettingsPatch(
    rawPatch: unknown,
  ): Promise<TranslationRelaySettingsState> {
    const patch = parseTranslationRelaySettingsPatch(rawPatch);
    ports.assertWritable?.();
    await store.writePatchAtomic(patch, { assertWritable: ports.assertWritable });
    return readTranslationRelaySettingsState();
  }

  async function resetTranslationRelaySettings(): Promise<TranslationRelaySettingsState> {
    ports.assertWritable?.();
    await store.resetAtomic({ assertWritable: ports.assertWritable });
    return readTranslationRelaySettingsState();
  }

  function onTranslationRelaySettingsChanged(listener: () => void): () => void {
    return store.onChanged(listener);
  }

  return {
    readTranslationRelaySettings,
    readTranslationRelaySettingsState,
    writeTranslationRelaySettingsPatch,
    resetTranslationRelaySettings,
    onTranslationRelaySettingsChanged,
    getStore: () => store,
  };
}
