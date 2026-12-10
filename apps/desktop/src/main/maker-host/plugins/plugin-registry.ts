import type { Plugin, PluginId } from './types.js';
import { DEFAULT_DISABLED_PLUGIN_IDS, ESSENTIAL_PLUGIN_IDS, GLOBAL_PLUGIN_IDS, HOSTED_ELSEWHERE_PLUGIN_IDS } from './types.js';
import type { SettingsReader } from './settings-reader.js';
import { createBuiltinPlugins } from './builtin-plugins.js';

export interface PluginRegistryDeps {
  settingsReader: SettingsReader;
}

export interface PluginEnableState {
  effectiveEnabled: boolean;
  productDefaultEnabled: boolean;
  projectOverride?: { enabled: boolean; workingDir: string } | null;
  userOverride?: { enabled: boolean } | null;
  globalOverride?: { enabled: boolean } | null;
  collabWorkspaceKind?: 'project' | 'dialogue';
}

export interface PluginListItem {
  id: string;
  name: string;
  description: string;
  source: 'builtin' | 'hub' | 'local';
  essential: boolean;
  effectiveEnabled: boolean;
  productDefaultEnabled: boolean;
  projectOverride?: { enabled: boolean; workingDir: string } | null;
  userOverride?: { enabled: boolean } | null;
  globalOverride?: { enabled: boolean } | null;
}

export class PluginRegistry {
  private plugins: Plugin[];
  private settingsReader: SettingsReader;

  constructor(deps: PluginRegistryDeps) {
    this.settingsReader = deps.settingsReader;
    this.plugins = createBuiltinPlugins();
  }

  isEnabled(pluginId: PluginId, workingDir?: string): boolean {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    if (!plugin && !ESSENTIAL_PLUGIN_IDS.has(pluginId)) return true;

    if (ESSENTIAL_PLUGIN_IDS.has(pluginId)) {
      return true;
    }

    if (GLOBAL_PLUGIN_IDS.has(pluginId)) {
      const globalVal = this.settingsReader.readGlobalPluginSetting(pluginId);
      if (globalVal !== null) return globalVal;
      return !DEFAULT_DISABLED_PLUGIN_IDS.has(pluginId);
    }

    if (workingDir) {
      const projectVal = this.settingsReader.readProjectPluginSetting(workingDir, pluginId);
      if (projectVal !== null) return projectVal;
    }

    const userVal = this.settingsReader.readGlobalPluginSetting(pluginId);
    if (userVal !== null) return userVal;

    return !DEFAULT_DISABLED_PLUGIN_IDS.has(pluginId);
  }

  async getEnableState(pluginId: PluginId, workingDir?: string): Promise<PluginEnableState> {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    const essential = plugin?.essential ?? ESSENTIAL_PLUGIN_IDS.has(pluginId);

    if (essential) {
      return {
        effectiveEnabled: true,
        productDefaultEnabled: true,
        projectOverride: null,
        userOverride: null,
        globalOverride: null,
      };
    }

    const productDefaultEnabled = !DEFAULT_DISABLED_PLUGIN_IDS.has(pluginId);

    let globalOverride: { enabled: boolean } | null = null;
    if (GLOBAL_PLUGIN_IDS.has(pluginId)) {
      const gv = this.settingsReader.readGlobalPluginSetting(pluginId);
      if (gv !== null) {
        globalOverride = { enabled: gv };
      }
      return {
        effectiveEnabled:
          globalOverride !== null ? globalOverride.enabled : productDefaultEnabled,
        productDefaultEnabled,
        projectOverride: null,
        userOverride: null,
        globalOverride,
      };
    }

    const userValue = this.settingsReader.readGlobalPluginSetting(pluginId);
    const userOverride = userValue === null ? null : { enabled: userValue };

    let projectOverride: { enabled: boolean; workingDir: string } | null = null;
    if (workingDir) {
      const pv = this.settingsReader.readProjectPluginSetting(workingDir, pluginId);
      if (pv !== null) {
        projectOverride = { enabled: pv, workingDir };
      }
    }

    const effectiveEnabled =
      projectOverride !== null
        ? projectOverride.enabled
        : userOverride !== null
          ? userOverride.enabled
          : productDefaultEnabled;

    return {
      effectiveEnabled,
      productDefaultEnabled,
      projectOverride,
      userOverride,
      globalOverride: null,
    };
  }

  async listPlugins(workingDir?: string, includeHidden = false): Promise<PluginListItem[]> {
    const results: PluginListItem[] = [];
    for (const plugin of this.plugins) {
      if (!includeHidden && ESSENTIAL_PLUGIN_IDS.has(plugin.id)) continue;
      if (
        !includeHidden && HOSTED_ELSEWHERE_PLUGIN_IDS.has(plugin.id)
        && !(workingDir === undefined && plugin.id === 'browser')
      ) {
        continue;
      }
      const state = await this.getEnableState(plugin.id, workingDir);
      results.push({
        id: plugin.id,
        name: plugin.name,
        description: plugin.description,
        source: plugin.source,
        essential: ESSENTIAL_PLUGIN_IDS.has(plugin.id),
        effectiveEnabled: state.effectiveEnabled,
        productDefaultEnabled: state.productDefaultEnabled,
        projectOverride: state.projectOverride ?? undefined,
        userOverride: state.userOverride ?? undefined,
        globalOverride: state.globalOverride ?? undefined,
      });
    }
    return results;
  }

  async setProjectEnabled(
    pluginId: PluginId,
    workingDir: string,
    enabled: boolean,
    options?: { assertWritable?: () => void },
  ): Promise<boolean> {
    if (ESSENTIAL_PLUGIN_IDS.has(pluginId)) return false;
    if (GLOBAL_PLUGIN_IDS.has(pluginId)) {
      return this.setEnabled(pluginId, enabled, options);
    }
    const userValue = this.settingsReader.readGlobalPluginSetting(pluginId);
    const productDefaultEnabled = !DEFAULT_DISABLED_PLUGIN_IDS.has(pluginId);
    if (userValue === null && enabled === productDefaultEnabled) {
      await this.settingsReader.clearProjectPluginSetting(workingDir, pluginId, options);
      return true;
    }
    await this.settingsReader.writeProjectPluginSetting(workingDir, pluginId, enabled, options);
    return true;
  }

  async clearProjectEnabled(
    pluginId: PluginId,
    workingDir: string,
    options?: { assertWritable?: () => void },
  ): Promise<boolean> {
    if (ESSENTIAL_PLUGIN_IDS.has(pluginId)) return false;
    if (GLOBAL_PLUGIN_IDS.has(pluginId)) {
      return this.clearEnabled(pluginId, options);
    }
    await this.settingsReader.clearProjectPluginSetting(workingDir, pluginId, options);
    return true;
  }

  async setEnabled(
    pluginId: PluginId,
    enabled: boolean,
    options?: { assertWritable?: () => void },
  ): Promise<boolean> {
    if (ESSENTIAL_PLUGIN_IDS.has(pluginId)) return false;
    await this.settingsReader.writeGlobalPluginSetting(pluginId, enabled, options);
    return true;
  }

  async clearEnabled(
    pluginId: PluginId,
    options?: { assertWritable?: () => void },
  ): Promise<boolean> {
    if (ESSENTIAL_PLUGIN_IDS.has(pluginId)) return false;
    await this.settingsReader.clearGlobalPluginSetting(pluginId, options);
    return true;
  }

  getDisabledRuntimePluginIds(workingDir?: string): string[] {
    return this.plugins
      .filter((plugin) =>
        plugin.id !== 'collab' &&
        !ESSENTIAL_PLUGIN_IDS.has(plugin.id) &&
        !GLOBAL_PLUGIN_IDS.has(plugin.id) &&
        !this.isEnabled(plugin.id, workingDir),
      )
      .map((plugin) => plugin.id);
  }

  getPlugins(): Plugin[] {
    return this.plugins.map((p) => ({
      ...p,
      capabilities: { ...p.capabilities, mcps: [...(p.capabilities.mcps ?? [])] },
    }));
  }
}
