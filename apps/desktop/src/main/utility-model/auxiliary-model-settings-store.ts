import { createAuxiliaryModelSettingsStore } from './auxiliaryModelSettingsStoreCore.js';
import { app } from 'electron';
import { isHostClientMode } from '../host-client-mode.js';
import { hasExclusiveSharedLegacyUserDataAccess, hasLegacyOwnerNamespaceClaim, isLegacyOwnerNamespaceClaimedByOtherOwner } from '../ownerNamespaceMigration.js';

let modelsRead: ((models: readonly string[]) => void) | undefined;

export function onAuxiliaryModelSettingsRead(observer: (models: readonly string[]) => void): void {
  modelsRead = observer;
}

const desktopStore = createAuxiliaryModelSettingsStore({
  app: { getPath: (name) => app.getPath(name) },
  hasExclusiveSharedLegacyUserDataAccess: (...args) => !isHostClientMode() && hasExclusiveSharedLegacyUserDataAccess(...args),
  hasLegacyOwnerNamespaceClaim: (...args) => hasLegacyOwnerNamespaceClaim(...args),
});
type Instance = typeof desktopStore;

export const __testing = desktopStore.__testing;

export const auxiliaryModelPortableSettings = desktopStore.auxiliaryModelPortableSettings;

export function migrateLegacyAuxiliaryModelSettings(...args: Parameters<Instance['migrateLegacyAuxiliaryModelSettings']>): ReturnType<Instance['migrateLegacyAuxiliaryModelSettings']> {
  return desktopStore.migrateLegacyAuxiliaryModelSettings(...args);
}

export function readAuxiliaryModelSettings(...args: Parameters<Instance['readAuxiliaryModelSettings']>): ReturnType<Instance['readAuxiliaryModelSettings']> {
  return readAuxiliaryModelSettingsState(...args).value;
}

export function readAuxiliaryModelSettingsState(...args: Parameters<Instance['readAuxiliaryModelSettingsState']>): ReturnType<Instance['readAuxiliaryModelSettingsState']> {
  const state = desktopStore.readAuxiliaryModelSettingsState(...args);
  modelsRead?.(state.value.models);
  return state;
}

export function isAuxiliaryModelCustomized(...args: Parameters<Instance['isAuxiliaryModelCustomized']>): ReturnType<Instance['isAuxiliaryModelCustomized']> {
  return readAuxiliaryModelSettings(...args).models.length > 0;
}

export function writeAuxiliaryModelSettingsPatch(...args: Parameters<Instance['writeAuxiliaryModelSettingsPatch']>): ReturnType<Instance['writeAuxiliaryModelSettingsPatch']> {
  return desktopStore.writeAuxiliaryModelSettingsPatch(...args);
}

export function resetAuxiliaryModelSettings(...args: Parameters<Instance['resetAuxiliaryModelSettings']>): ReturnType<Instance['resetAuxiliaryModelSettings']> {
  return desktopStore.resetAuxiliaryModelSettings(...args);
}

export function inspectAuxiliaryModelSettings(options: { ownerRoot: string; userDataPath: string; ownerId: string }): ReturnType<Instance['inspectAuxiliaryModelSettings']> {
  return desktopStore.inspectAuxiliaryModelSettings({ ...options, isLegacyOwnerNamespaceClaimedByOtherOwner: (...args) => isLegacyOwnerNamespaceClaimedByOtherOwner(...args) });
}

export function getAuxiliaryModelSettingsStore() { return desktopStore.getAuxiliaryModelSettingsStore(); }
