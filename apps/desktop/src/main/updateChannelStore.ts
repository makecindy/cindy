import { app } from 'electron';
import path from 'node:path';
import { resolveAttachedServiceProfile } from './attachedClientDataCore.js';

import { supportsBetaUpdateChannel } from '../shared/updateChannelCapability';
import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './maker-host/settings-inspection.js';

const log = desktopMakerLogger.child('update-channel-settings');

export function inspectUpdateChannelSettings() {
  const result = inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      enableBeta: isSettingBoolean, orgDefaultEnableBeta: isSettingBoolean,
    }),
  });
  if (result.status !== 'ready') return result;
  const customizedKeys = result.sources.enableBeta === 'override' ? ['enableBeta'] : [];
  const enableBeta = resolveEffectiveEnableBeta({ value: result.value, defaults: DEFAULTS,
    isCustomized: customizedKeys.length > 0, customizedKeys });
  return { ...result, value: { ...result.value, enableBeta } };
}

export interface UpdateChannelSettings {
  enableBeta: boolean;
  orgDefaultEnableBeta: boolean;
}

const DEFAULTS: UpdateChannelSettings = {
  enableBeta: false,
  orgDefaultEnableBeta: false,
};

function settingsFilePath(): string {
  return path.join(resolveAttachedServiceProfile(app.getPath('userData')), 'update-channel-settings.json');
}

function normalize(raw: unknown): UpdateChannelSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    enableBeta: typeof r.enableBeta === 'boolean' ? r.enableBeta : DEFAULTS.enableBeta,
    orgDefaultEnableBeta: r.orgDefaultEnableBeta === true,
  };
}

export function resolveEffectiveEnableBeta(
  state: OverrideSettingsState<UpdateChannelSettings>,
): boolean {
  return state.customizedKeys.includes('enableBeta')
    ? state.value.enableBeta
    : state.value.orgDefaultEnableBeta;
}

function resolveEffectiveSettings(
  state: OverrideSettingsState<UpdateChannelSettings>,
): UpdateChannelSettings {
  return {
    enableBeta: resolveEffectiveEnableBeta(state),
    orgDefaultEnableBeta: state.value.orgDefaultEnableBeta,
  };
}

const store = createOverrideSettingsFile<UpdateChannelSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'update-channel',
});

export function readUpdateChannelSettings(): UpdateChannelSettings {
  store.invalidateIfChanged();
  return resolveEffectiveSettings(store.readState());
}

export function readUpdateChannelSettingsState(): OverrideSettingsState<UpdateChannelSettings> {
  return store.readState();
}

export async function writeEnableBeta(enableBeta: boolean): Promise<void> {
  await store.writePatchAtomic({ enableBeta }, { preserveDefaults: true });
  log.info('beta update channel setting written', { enableBeta });
}

export function isEnableBetaUserCustomized(): boolean {
  return store.readState().customizedKeys.includes('enableBeta');
}

export async function tryEnableUncustomizedBetaAtomic(
  shouldWrite: () => boolean = () => true,
): Promise<boolean> {
  let wrote = false;
  await store.updateAtomic((current) => {
    if (
      !shouldWrite() ||
      current.customizedKeys.includes('enableBeta') ||
      current.value.enableBeta
    ) {
      return {};
    }
    wrote = true;
    return { orgDefaultEnableBeta: true };
  });
  if (wrote) {
    log.info('beta update channel setting written', {
      enableBeta: true,
      source: 'xd-org-default',
    });
  }
  return wrote;
}

export async function resetUpdateChannelSettings(): Promise<UpdateChannelSettings> {
  return store.resetAtomic();
}

export function isBetaChannelEnabled(): boolean {
  if (!supportsBetaUpdateChannel(process.platform, process.arch)) return false;
  return readUpdateChannelSettings().enableBeta;
}

export const __testing = { normalize };

export const updateChannelPortableSettings = portableOverrideSettings(store);
