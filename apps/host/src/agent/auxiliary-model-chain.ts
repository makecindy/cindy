import { createAuxiliaryModelSettingsStore } from '../../../desktop/src/main/utility-model/auxiliaryModelSettingsStoreCore.js';
import { createAuxiliaryModelChainResolver } from '../../../desktop/src/main/utility-model/resolveAuxiliaryModelChainCore.js';

/**
 * The auxiliary-model chain the desktop resolves (auxiliary-model-settings-store.ts,
 * resolveAuxiliaryModelChain.ts), over the same owner-scoped settings file in this profile.
 *
 * In client mode the Host is the only writer of that file (the settings channels,
 * auxiliary-models.ts). Two answers differ from the desktop:
 * - The legacy-namespace checks answer false. A Host profile is not the desktop's shared
 *   pre-owner userData, so the unscoped legacy voice file is never read, and a legacy format
 *   in the owner directory is used in memory only; saving a chain replaces it.
 * - An unreadable settings file is kept instead of deleted. It still reads as automatic, as
 *   it does on the desktop once deleted.
 * `assertWritable` guards every write step (the profile hold); `onSettingsRead` sees each
 * normalized read, as the desktop's onAuxiliaryModelSettingsRead.
 */
export function createHostAuxiliaryModelChain(options: {
  userDataDir: string;
  expandRouteRef?: (routeId: string) => string[];
  assertWritable?: () => void;
  onSettingsRead?: (models: readonly string[]) => void;
}) {
  const store = createAuxiliaryModelSettingsStore({
    app: { getPath: () => options.userDataDir },
    hasExclusiveSharedLegacyUserDataAccess: () => false,
    hasLegacyOwnerNamespaceClaim: () => false,
    preserveUnreadableFile: true,
    ...(options.assertWritable ? { assertWritable: options.assertWritable } : {}),
  });
  const readAuxiliaryModelSettingsState = () => {
    const state = store.readAuxiliaryModelSettingsState();
    options.onSettingsRead?.(state.value.models);
    return state;
  };
  const settings = {
    ...store,
    readAuxiliaryModelSettingsState,
    readAuxiliaryModelSettings: () => readAuxiliaryModelSettingsState().value,
  };
  const chain = createAuxiliaryModelChainResolver({
    readAuxiliaryModelSettings: () => settings.readAuxiliaryModelSettings(),
    ...(options.expandRouteRef ? { expandRouteRef: options.expandRouteRef } : {}),
  });
  return { settings, chain };
}
