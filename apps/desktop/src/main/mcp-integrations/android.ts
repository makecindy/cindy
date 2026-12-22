import { assertAndroidDispatch } from '../maker-ipc/androidSettingsActionsCore.js';
import { app } from 'electron';
import { readAndroidAutomationSettings } from '../android-automation-settings-store.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { createAndroidRuntime } from './androidRuntimeCore.js';

export type { AndroidMcpDepsOptions } from './androidRuntimeCore.js';

export const {
  clearAndroidStateSnapshotsForTest,
  setServerPreExistedForTest,
  disposeAndroidAdb,
  setAndroidPlatformToolsDownloadTimeoutForTest,
  setAndroidAutomationSettingsReaderForTest,
  resolveAdbCommandDetails,
  prepareAndroidAdb,
  callAndroidDriverTool,
  getAndroidStatusSummary,
  getAndroidMcpDeps,
} = createAndroidRuntime({
  getPath: name => app.getPath(name),
  getAppPath: () => app.getAppPath(),
  resourcesPath: () => process.resourcesPath,
  readSettings: () => readAndroidAutomationSettings(),
  outboundFetch: (...args) => outboundFetch(...args),
  assertDispatch: () => assertAndroidDispatch(),
  probe: null,
});
