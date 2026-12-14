import {
  readGitSafetySettingsState,
  resetGitSafetySettings,
  writeGitSafetyMode,
  type GitSafetyMode,
} from '../../../desktop/src/main/maker-host/git-safety-settings-store.js';
import {
  createOutboundProxyBypassSettingsFile,
  parseOutboundProxyBypassDomainsInput,
} from '../../../desktop/src/main/maker-host/outboundProxyBypassSettingsCore.js';
import { createSessionRuntimeFallbackSettingsFile } from '../../../desktop/src/main/maker-host/sessionRuntimeFallbackSettingsCore.js';
import { createSilentEncryptedRetryStore } from '../../../desktop/src/main/maker-host/silentEncryptedRetryCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { invalidateHostOutboundProxyCache } from '../outbound-proxy.js';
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

interface OutboundProxyBypassReadWire {
  domains: string;
  isCustomized: boolean;
  defaultDomains: string;
}

interface OutboundProxyBypassWriteWire extends OutboundProxyBypassReadWire {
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

const OUTBOUND_PROXY_BYPASS_READ_FIELDS = {
  defaultDomains: 'required',
  domains: 'required',
  isCustomized: 'required',
} as const satisfies ResultFields<OutboundProxyBypassReadWire>;

const OUTBOUND_PROXY_BYPASS_WRITE_FIELDS = {
  defaultDomains: 'required',
  domains: 'required',
  effective: 'required',
  isCustomized: 'required',
} as const satisfies ResultFields<OutboundProxyBypassWriteWire>;

export const MAKER_CORE_SETTINGS_RESULT_FIELDS = {
  'maker:git-safety:get': { result: GIT_SAFETY_FIELDS },
  'maker:git-safety:reset': { result: GIT_SAFETY_FIELDS },
  'maker:git-safety:set': { result: GIT_SAFETY_FIELDS },
  'maker:outbound-proxy-bypass:get': { result: OUTBOUND_PROXY_BYPASS_READ_FIELDS },
  'maker:outbound-proxy-bypass:reset': { result: OUTBOUND_PROXY_BYPASS_WRITE_FIELDS },
  'maker:outbound-proxy-bypass:set': { result: OUTBOUND_PROXY_BYPASS_WRITE_FIELDS },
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
  const outboundProxyBypassStore = createOutboundProxyBypassSettingsFile(deps.getUserDataDir);
  const fallbackStore = createSessionRuntimeFallbackSettingsFile(deps.getUserDataDir);
  const retryStore = createSilentEncryptedRetryStore({ getUserDataDir: deps.getUserDataDir });

  const outboundProxyBypassWire = (): OutboundProxyBypassReadWire => {
    const state = outboundProxyBypassStore.readState();
    return {
      domains: state.value.domains,
      isCustomized: state.isCustomized,
      defaultDomains: state.defaults.domains,
    };
  };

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
    'maker:outbound-proxy-bypass:get': () => outboundProxyBypassWire(),
    'maker:outbound-proxy-bypass:reset': () => {
      outboundProxyBypassStore.reset();
      invalidateHostOutboundProxyCache();
      return { ...outboundProxyBypassWire(), effective: 'immediate' as const };
    },
    'maker:outbound-proxy-bypass:set': ([domains]) => {
      const normalized = parseOutboundProxyBypassDomainsInput(domains);
      if (normalized === null) {
        throwIpcError('INVALID_PARAMS', 'outbound proxy bypass domains must be a valid string');
      }
      outboundProxyBypassStore.writePatch({ domains: normalized });
      invalidateHostOutboundProxyCache();
      return { ...outboundProxyBypassWire(), effective: 'immediate' as const };
    },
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
