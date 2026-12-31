import type { WorktreesServices } from './worktrees.js';

export type PluginOperationsServices = Pick<WorktreesServices, 'plugins'>;

export function wirePluginOperations(ports: PluginOperationsServices) {
  return { pluginOperationsRuntime: () => ports.plugins };
}
