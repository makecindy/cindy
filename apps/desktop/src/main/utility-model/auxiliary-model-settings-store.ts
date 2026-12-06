/**
 * Main-process source of truth for the shared auxiliary-model chain.
 *
 * Only an explicit `models` override is persisted. An empty list (or a missing
 * file) means “automatic”, so restoring the default deletes the file rather
 * than writing a snapshot of the current built-in chain.
 */

// The store itself lives in auxiliaryModelSettingsStoreCore.ts (shared with the Node Host).
// This module builds the single Desktop instance; its ports resolve the Desktop modules when
// called, never when this module loads.
import { createAuxiliaryModelSettingsStore } from './auxiliaryModelSettingsStoreCore.js';
import { app } from 'electron';
import { isHostClientMode } from '../host-client-mode.js';
import { hasExclusiveSharedLegacyUserDataAccess, hasLegacyOwnerNamespaceClaim, isLegacyOwnerNamespaceClaimedByOtherOwner } from '../ownerNamespaceMigration.js';

let modelsRead: ((models: readonly string[]) => void) | undefined;

/** Observe normalized, effective file reads, including supported external edits. */
export function onAuxiliaryModelSettingsRead(observer: (models: readonly string[]) => void): void {
  modelsRead = observer;
}

const desktopStore = createAuxiliaryModelSettingsStore({
  app: { getPath: (name) => app.getPath(name) },
  // A Host client never migrates the file on a read (dictation reads it here): the Node Host is its
  // only writer then, and it reads the legacy pins without migrating them (auxiliary-model-chain.ts).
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

/** 只观察保存事实：不自动迁移，不加载环境 override、动态目录或凭据。 */
export function inspectAuxiliaryModelSettings(options: { ownerRoot: string; userDataPath: string; ownerId: string }): ReturnType<Instance['inspectAuxiliaryModelSettings']> {
  return desktopStore.inspectAuxiliaryModelSettings({ ...options, isLegacyOwnerNamespaceClaimedByOtherOwner: (...args) => isLegacyOwnerNamespaceClaimedByOtherOwner(...args) });
}

/** Internal Host settings adapter; uses the native persistence and revision lock. */
export function getAuxiliaryModelSettingsStore() { return desktopStore.getAuxiliaryModelSettingsStore(); }
