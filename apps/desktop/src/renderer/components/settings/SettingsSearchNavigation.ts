import { createContext, useContext } from 'react';
import type { SettingsSearchEntry } from './settingsSearchTypes';

export const SettingsSearchNavigationContext = createContext<{
  entry: SettingsSearchEntry | null;
  activation: number;
  scrollContainer?: HTMLDivElement | null;
  openSetting?: (entry: SettingsSearchEntry) => void;
}>({ entry: null, activation: 0 });

export function useSettingsSearchNavigation() {
  return useContext(SettingsSearchNavigationContext);
}
