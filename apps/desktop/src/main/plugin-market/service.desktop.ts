import { app, dialog } from 'electron';
import { getAccessToken, getAuthState } from '../authManager.js';
import * as brain from '../cindy-brain/index.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { getResolvedMainLocale } from '../i18n.desktop.js';
import { capturePluginUsageOperationReporter } from '../plugin-usage/current.js';
import { createDesktopPluginMarketApi } from './api.desktop.js';
import { defaultInstallSubject } from './defaultInstallSubject.js';
import { downloadVerifiedPlugin } from './download.js';
import { commitCustomMarketPlugin, packCustomMarketPlugin } from './install.js';
import { installDesktopMarketFactory } from './servicePorts.js';

export * from './service.js';

installDesktopMarketFactory({
  createApi: () => createDesktopPluginMarketApi(),
  ports: () => ({
    getAuthState: () => getAuthState(),
    getAccessToken: () => getAccessToken(),
    endpoint: () => getClientEndpoint('pluginApiBaseUrl'),
    locale: () => getResolvedMainLocale(),
    getGhostManager: () => brain.getGhostManager(),
    readInitializedGhostUninstallRoster: () => brain.readInitializedGhostUninstallRoster(),
    isGhostAvailableForActiveSession: id => brain.isGhostAvailableForActiveSession(id),
    builtinSeedYieldsToStoreVersion: (id, version) => brain.builtinSeedYieldsToStoreVersion(id, version),
    defaultInstallSubject,
    desktopEffects: {
      tempRoot: () => app.getPath('temp'),
      selectDirectory: options => dialog.showOpenDialog(options),
      downloadVerifiedPlugin, commitCustomMarketPlugin, packCustomMarketPlugin,
      capturePluginUsageOperationReporter: () => capturePluginUsageOperationReporter(),
      confirmLegacyLibraryReattach: input => brain.confirmLegacyLibraryReattach(input),
      hasAdditionalGhostActivity: id => brain.hasAdditionalGhostActivity(id),
      hasPendingGhostCalls: id => brain.hasPendingGhostCalls(id),
      hasRunningGhostCindyWork: id => brain.hasRunningGhostCindyWork(id),
      hasRunningGhostErrand: id => brain.hasRunningGhostErrand(id),
      installOrUpdateMarketGhostPackage: (file, input) => brain.installOrUpdateMarketGhostPackage(file, input),
      isBuiltinGhostRemovedByUser: id => brain.isBuiltinGhostRemovedByUser(id),
      refreshPluginUsageBindings: force => brain.refreshPluginUsageBindings(force),
      republishGhostRoster: (...args) => brain.republishGhostRoster(...args),
      uninstallGhostAndCleanup: (...args) => brain.uninstallGhostAndCleanup(...args),
    },
  }),
});
