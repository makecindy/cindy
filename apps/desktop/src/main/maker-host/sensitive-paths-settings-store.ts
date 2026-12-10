import { getUserDataDir } from '../userDataPath.js';
import { createSensitivePathsSettingsStore } from './sensitivePathsSettingsCore.js';

export type { SensitivePathRuntimeState, SensitivePathsSettings, SensitivePathsWire } from './sensitivePathsSettingsCore.js';

const desktopSensitivePaths = createSensitivePathsSettingsStore({ getUserDataDir: () => getUserDataDir() });
type Instance = typeof desktopSensitivePaths;

export function readSensitivePathRuntime(): ReturnType<Instance['readSensitivePathRuntime']> {
  return desktopSensitivePaths.readSensitivePathRuntime();
}

export function readSensitivePathPatterns(): ReturnType<Instance['readSensitivePathPatterns']> {
  return desktopSensitivePaths.readSensitivePathPatterns();
}

export function readSensitivePathsWire(): ReturnType<Instance['readSensitivePathsWire']> {
  return desktopSensitivePaths.readSensitivePathsWire();
}

export function readSensitivePathFilter(): ReturnType<Instance['readSensitivePathFilter']> {
  return desktopSensitivePaths.readSensitivePathFilter();
}

export function addSensitivePath(input: unknown): ReturnType<Instance['addSensitivePath']> {
  return desktopSensitivePaths.addSensitivePath(input);
}

export function removeSensitivePath(input: unknown): ReturnType<Instance['removeSensitivePath']> {
  return desktopSensitivePaths.removeSensitivePath(input);
}
