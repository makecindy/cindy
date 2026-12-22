import { createTranslationRelaySettingsStore } from './translationRelaySettingsStoreCore.js';

const desktopStore = createTranslationRelaySettingsStore();
type Instance = typeof desktopStore;

export function readTranslationRelaySettings(
  ...args: Parameters<Instance['readTranslationRelaySettings']>
): ReturnType<Instance['readTranslationRelaySettings']> {
  return desktopStore.readTranslationRelaySettings(...args);
}

export function readTranslationRelaySettingsState(
  ...args: Parameters<Instance['readTranslationRelaySettingsState']>
): ReturnType<Instance['readTranslationRelaySettingsState']> {
  return desktopStore.readTranslationRelaySettingsState(...args);
}

export function writeTranslationRelaySettingsPatch(
  ...args: Parameters<Instance['writeTranslationRelaySettingsPatch']>
): ReturnType<Instance['writeTranslationRelaySettingsPatch']> {
  return desktopStore.writeTranslationRelaySettingsPatch(...args);
}

export function resetTranslationRelaySettings(
  ...args: Parameters<Instance['resetTranslationRelaySettings']>
): ReturnType<Instance['resetTranslationRelaySettings']> {
  return desktopStore.resetTranslationRelaySettings(...args);
}

export function onTranslationRelaySettingsChanged(
  ...args: Parameters<Instance['onTranslationRelaySettingsChanged']>
): ReturnType<Instance['onTranslationRelaySettingsChanged']> {
  return desktopStore.onTranslationRelaySettingsChanged(...args);
}
