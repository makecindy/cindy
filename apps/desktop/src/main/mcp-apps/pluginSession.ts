import { getGhostManager, getPluginSessionInstallationKey } from '../cindy-brain/index.js';
import { findInstalledGhostByInstanceId } from '../../shared/pluginIdentity.js';
import { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import type { McpAppResourceBinding } from './host.js';
import { createPluginSessionPages, type PluginSessionPageOptions } from './pluginSessionCore.js';

const pages = createPluginSessionPages({
  findGhost(instanceId) {
    const manager = getGhostManager();
    return manager.findInstalledInstance(instanceId)
      ?? findInstalledGhostByInstanceId(manager.list(), instanceId);
  },
  sourceKey: ghost => getPluginSessionInstallationKey(ghost),
  readHostUi: instanceId => readPluginHostUi(instanceId),
});

export function requirePluginSessionView(instanceId: string, viewId: string, sourceKey?: string) {
  return pages.requireView(instanceId, viewId, sourceKey);
}

export function bindPluginSessionPage(sessionId: string, options: PluginSessionPageOptions): Promise<McpAppResourceBinding> {
  return pages.bind(sessionId, options);
}
