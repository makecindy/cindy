import { createAuxiliaryModelSettingsStore } from '../../../desktop/src/main/utility-model/auxiliaryModelSettingsStoreCore.js';
import { createAuxiliaryModelChainResolver } from '../../../desktop/src/main/utility-model/resolveAuxiliaryModelChainCore.js';

export function createHostAuxiliaryModelChain(options: {
  userDataDir: string;
  expandRouteRef?: (routeId: string) => string[];
  expandRouteRefStable?: (routeId: string) => string[];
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
    ...(options.expandRouteRefStable ? { expandRouteRefStable: options.expandRouteRefStable } : {}),
  });
  return { settings, chain };
}
