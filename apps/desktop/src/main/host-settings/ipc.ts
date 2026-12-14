import { readModelSettings, validateModelSettingsChange, commitModelSettings } from './additionalModels.js';
import { applyAdditionalSettings } from './additionalApplication.js';
import { configureAdditionalNativeOperations } from './additionalRuntime.js';
import { nativeSettingsOperations } from './additionalNative.js';
import { configureHostSettingsApplication } from './index.js';
import { isManagedCloudInstance } from './personalization.js';
import { registerHostAppSettingsSections } from './appSettingsSections.js';

let registered = false;
export function registerHostSettingsIpc(databaseWarningChanged: () => void): void {
  if (registered) return;
  registered = true;
  configureAdditionalNativeOperations(nativeSettingsOperations);
  configureHostSettingsApplication({ models: { read: readModelSettings, validate: validateModelSettingsChange, commit: commitModelSettings }, additional: applyAdditionalSettings, databaseWarning: databaseWarningChanged });
  if (isManagedCloudInstance()) registerHostAppSettingsSections();
}
