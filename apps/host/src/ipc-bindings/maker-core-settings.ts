import {
  readGitSafetySettingsState,
  resetGitSafetySettings,
  writeGitSafetyMode,
  type GitSafetyMode,
} from '../../../desktop/src/main/maker-host/git-safety-settings-store.js';
import { createSessionRuntimeFallbackSettingsFile } from '../../../desktop/src/main/maker-host/sessionRuntimeFallbackSettingsCore.js';
import { createSilentEncryptedRetryStore } from '../../../desktop/src/main/maker-host/silentEncryptedRetryCore.js';
import {
  createSensitivePathsSettingsStore,
  type SensitivePathsWire,
} from '../../../desktop/src/main/maker-host/sensitivePathsSettingsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerCoreSettingsDeps {
  readonly getUserDataDir: () => string;
}

interface GitSafetyWire {
  mode: GitSafetyMode;
  autoSnapshotEnabled: boolean;
  autoInitProjectGit: boolean;
  isCustomized: boolean;
  defaultMode: GitSafetyMode;
  defaultAutoSnapshotEnabled: boolean;
}

interface ToggleReadWire {
  enabled: boolean;
  isCustomized: boolean;
  defaultEnabled: boolean;
}

interface ToggleWriteWire extends ToggleReadWire {
  effective: 'immediate';
}

const GIT_SAFETY_FIELDS = {
  autoInitProjectGit: 'required',
  autoSnapshotEnabled: 'required',
  defaultAutoSnapshotEnabled: 'required',
  defaultMode: 'required',
  isCustomized: 'required',
  mode: 'required',
} as const satisfies ResultFields<GitSafetyWire>;

const TOGGLE_READ_FIELDS = {
  defaultEnabled: 'required',
  enabled: 'required',
  isCustomized: 'required',
} as const satisfies ResultFields<ToggleReadWire>;

const TOGGLE_WRITE_FIELDS = {
  defaultEnabled: 'required',
  effective: 'required',
  enabled: 'required',
  isCustomized: 'required',
} as const satisfies ResultFields<ToggleWriteWire>;

const SENSITIVE_PATHS_FIELDS = {
  maxPatternLength: 'required',
  maxPatterns: 'required',
  patterns: 'required',
  unreadable: 'required',
} as const satisfies ResultFields<SensitivePathsWire>;

export const MAKER_CORE_SETTINGS_RESULT_FIELDS = {
  'maker:git-safety:get': { result: GIT_SAFETY_FIELDS },
  'maker:git-safety:reset': { result: GIT_SAFETY_FIELDS },
  'maker:git-safety:set': { result: GIT_SAFETY_FIELDS },
  'maker:sensitive-paths:add': { result: SENSITIVE_PATHS_FIELDS },
  'maker:sensitive-paths:get': { result: SENSITIVE_PATHS_FIELDS },
  'maker:sensitive-paths:remove': { result: SENSITIVE_PATHS_FIELDS },
  'maker:session-runtime-fallback:get': { result: TOGGLE_READ_FIELDS },
  'maker:session-runtime-fallback:reset': { result: TOGGLE_WRITE_FIELDS },
  'maker:session-runtime-fallback:set': { result: TOGGLE_WRITE_FIELDS },
  'maker:silent-encrypted-retry:get': { result: TOGGLE_READ_FIELDS },
  'maker:silent-encrypted-retry:reset': { result: TOGGLE_WRITE_FIELDS },
  'maker:silent-encrypted-retry:set': { result: TOGGLE_WRITE_FIELDS },
} as const satisfies HostIpcResultFields;

function gitSafetyWire(): GitSafetyWire {
  const state = readGitSafetySettingsState();
  return {
    mode: state.value.mode,
    autoSnapshotEnabled: state.value.autoSnapshotEnabled,
    autoInitProjectGit: state.value.autoInitProjectGit,
    isCustomized: state.isCustomized,
    defaultMode: state.defaults.mode,
    defaultAutoSnapshotEnabled: state.defaults.autoSnapshotEnabled,
  };
}

export function makerCoreSettingsIpcBindings(deps: MakerCoreSettingsDeps): Record<string, HostIpcBinding> {
  const fallbackStore = createSessionRuntimeFallbackSettingsFile(deps.getUserDataDir);
  const retryStore = createSilentEncryptedRetryStore({ getUserDataDir: deps.getUserDataDir });
  const sensitivePaths = createSensitivePathsSettingsStore({ getUserDataDir: deps.getUserDataDir });

  const sessionRuntimeFallbackWire = (): ToggleReadWire => {
    const state = fallbackStore.readState();
    return {
      enabled: state.value.enabled,
      isCustomized: state.isCustomized,
      defaultEnabled: state.defaults.enabled,
    };
  };

  const silentEncryptedRetryWire = (): ToggleReadWire => {
    const state = retryStore.readSilentEncryptedRetrySettingsState();
    return {
      enabled: state.value.enabled,
      isCustomized: state.isCustomized,
      defaultEnabled: state.defaults.enabled,
    };
  };

  return {
    'maker:git-safety:get': () => gitSafetyWire(),
    'maker:git-safety:reset': () => {
      resetGitSafetySettings();
      return gitSafetyWire();
    },
    'maker:git-safety:set': ([mode]) => {
      if (mode !== 'off' && mode !== 'existing-git' && mode !== 'all-projects') {
        throwIpcError('INVALID_PARAMS', 'git safety mode required');
      }
      writeGitSafetyMode(mode);
      return gitSafetyWire();
    },
    'maker:sensitive-paths:add': ([pattern]) => sensitivePaths.addSensitivePath(pattern),
    'maker:sensitive-paths:get': () => sensitivePaths.readSensitivePathsWire(),
    'maker:sensitive-paths:remove': ([pattern]) => sensitivePaths.removeSensitivePath(pattern),
    'maker:session-runtime-fallback:get': () => sessionRuntimeFallbackWire(),
    'maker:session-runtime-fallback:reset': () => {
      fallbackStore.reset();
      return { ...sessionRuntimeFallbackWire(), effective: 'immediate' as const };
    },
    'maker:session-runtime-fallback:set': ([enabled]) => {
      if (typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'session runtime fallback enabled required (boolean)');
      }
      fallbackStore.writePatch({ enabled });
      return { ...sessionRuntimeFallbackWire(), effective: 'immediate' as const };
    },
    'maker:silent-encrypted-retry:get': () => silentEncryptedRetryWire(),
    'maker:silent-encrypted-retry:reset': () => {
      retryStore.resetSilentEncryptedRetrySettings();
      return { ...silentEncryptedRetryWire(), effective: 'immediate' as const };
    },
    'maker:silent-encrypted-retry:set': ([enabled]) => {
      if (typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'silent encrypted retry enabled required (boolean)');
      }
      retryStore.writeSilentEncryptedRetryEnabled(enabled);
      return { ...silentEncryptedRetryWire(), effective: 'immediate' as const };
    },
  };
}
