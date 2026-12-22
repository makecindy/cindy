import { createPiNativeCompatOverridesStore } from './piNativeCompatOverridesStoreCore.js';
import { app } from 'electron';

const desktopPiNativeCompatOverrides = createPiNativeCompatOverridesStore({
  app: { getPath: (name) => app.getPath(name) },
});
type Instance = typeof desktopPiNativeCompatOverrides;

export function readPiNativeCompatOverride(...args: Parameters<Instance['readPiNativeCompatOverride']>): ReturnType<Instance['readPiNativeCompatOverride']> {
  return desktopPiNativeCompatOverrides.readPiNativeCompatOverride(...args);
}

export function recordPiNativeCompatOverride(...args: Parameters<Instance['recordPiNativeCompatOverride']>): ReturnType<Instance['recordPiNativeCompatOverride']> {
  return desktopPiNativeCompatOverrides.recordPiNativeCompatOverride(...args);
}
