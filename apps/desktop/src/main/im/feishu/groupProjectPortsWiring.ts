import { createLogger } from '../../logger.js';
import { getDesktopProviderService } from '../../maker-host/createDesktopProviderService.js';
import {
  currentImRemovedProjects,
  currentPluginImProjectWorkspaces,
  loadImControlProjectCatalog,
  readPluginImProjectCatalog,
} from '../../hook-control/ipc.js';
import {
  resolveSharedImProjectConfig,
  sharedImProjectDefaultsFingerprint,
} from '../../hook-control/session-runner.desktop.js';
import { getSharedProjectPref } from '../../hook-control/sharedProjectPrefs.js';
import { setControlProjectCatalogSource } from '../shared/controlProjects.js';
import { setImProjectPorts } from '../shared/imProjectPorts.js';

const log = createLogger('im/feishu/group-project');

export function wireFeishuGroupProjectPorts(): void {
  setControlProjectCatalogSource(loadImControlProjectCatalog);
  setImProjectPorts({
    projectWorkspaces: () => currentPluginImProjectWorkspaces(),
    removedProjects: () => currentImRemovedProjects(),
    syncProjectWorkspaces: async () => {
      await readPluginImProjectCatalog();
    },
    projectPermissionMode: (alias) => getSharedProjectPref(alias).permissionMode,
    projectFingerprint: (alias) => sharedImProjectDefaultsFingerprint(alias),
    resolveProject: (alias, providers, options) => resolveSharedImProjectConfig(alias, log, providers, options),
    listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: true }),
  });
}
